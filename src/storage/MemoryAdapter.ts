import type { Operation } from '../core/oplog';
import { compareOps } from '../core/oplog';
import {
  type ImportLedger,
  type OpRecord,
  type ProjectSummary,
  type StorageAdapter,
  type StoredMediaBlob,
} from './StorageAdapter';

/**
 * In-memory StorageAdapter.
 * -----------------------------------------------------------------------------
 * Used by tests and as a fallback when IndexedDB is unavailable. It mirrors the
 * atomicity contract: appendOp mutates a private array only after validation,
 * so a thrown error leaves the log unchanged. Data lives only for the lifetime
 * of the process (no durability) — the fault wrapper layers failures on top.
 */
export class MemoryAdapter implements StorageAdapter {
  private logs = new Map<string, Operation[]>();
  private meta = new Map<string, { name: string; createdAt: number; updatedAt: number }>();
  private media = new Map<string, StoredMediaBlob>();
  private imports = new Map<string, ImportLedger>();

  private mediaKey(projectId: string, mediaId: string): string {
    return `${projectId}::${mediaId}`;
  }

  async init(): Promise<void> {
    // Nothing to set up.
  }

  async listProjects(): Promise<ProjectSummary[]> {
    return [...this.meta.entries()]
      .map(([id, m]) => ({
        id,
        name: m.name,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
        opCount: this.logs.get(id)?.length ?? 0,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async appendOp(projectId: string, op: Operation): Promise<void> {
    const log = this.logs.get(projectId) ?? [];
    // De-dup identical replays (idempotent across windows). Two windows may
    // legitimately choose the same seq — that is resolved by compareOps at
    // read time, not rejected here.
    if (log.some((existing) => existing.opId === op.opId)) return;
    const next = [...log, { ...op }];
    this.logs.set(projectId, next);
    if (op.kind === 'project.create') {
      this.meta.set(projectId, { name: op.projectName, createdAt: op.ts, updatedAt: op.ts });
    } else {
      const m = this.meta.get(projectId);
      if (m) m.updatedAt = op.ts;
    }
  }

  async readLog(projectId: string): Promise<Operation[]> {
    return (this.logs.get(projectId) ?? [])
      .map((op) => ({ ...op }))
      .sort(compareOps);
  }

  async appendOpsBatch(records: OpRecord[], ledger: ImportLedger): Promise<number> {
    // Stage into a working copy per project, then commit atomically: if nothing
    // throws, we swap the maps in. Mirrors the single-transaction guarantee of
    // the IndexedDB adapter so an interrupted batch leaves no partial state.
    const staged = new Map<string, Operation[]>();
    let newlyCommitted = 0;
    for (const { projectId, op } of records) {
      const base = staged.get(projectId) ?? [...(this.logs.get(projectId) ?? [])];
      if (!base.some((existing) => existing.opId === op.opId)) {
        base.push({ ...op });
        newlyCommitted += 1;
      }
      staged.set(projectId, base);
    }
    // Commit.
    for (const [projectId, log] of staged) {
      this.logs.set(projectId, log);
      for (const op of log) {
        if (op.kind === 'project.create' && !this.meta.has(projectId)) {
          this.meta.set(projectId, { name: op.projectName, createdAt: op.ts, updatedAt: op.ts });
        }
      }
      const m = this.meta.get(projectId);
      if (m) m.updatedAt = Date.now();
    }
    this.imports.set(ledger.checksum, { ...ledger, updatedAt: Date.now() });
    return newlyCommitted;
  }

  async getImportLedger(checksum: string): Promise<ImportLedger | null> {
    const rec = this.imports.get(checksum);
    return rec ? { ...rec } : null;
  }

  async clearImportLedger(checksum: string): Promise<void> {
    this.imports.delete(checksum);
  }

  async existingOpIds(projectId: string, opIds: string[]): Promise<Set<string>> {
    const log = this.logs.get(projectId) ?? [];
    const have = new Set(log.map((op) => op.opId));
    return new Set(opIds.filter((id) => have.has(id)));
  }

  async putMediaBlob(record: StoredMediaBlob): Promise<void> {
    this.media.set(this.mediaKey(record.projectId, record.mediaId), { ...record });
  }

  async getMediaBlob(projectId: string, mediaId: string): Promise<StoredMediaBlob | null> {
    return this.media.get(this.mediaKey(projectId, mediaId)) ?? null;
  }

  async deleteProject(projectId: string): Promise<void> {
    this.logs.delete(projectId);
    this.meta.delete(projectId);
    for (const key of [...this.media.keys()]) {
      if (key.startsWith(`${projectId}::`)) this.media.delete(key);
    }
  }

  async estimate(): Promise<{ usage: number; quota: number } | null> {
    return null;
  }

  close(): void {
    // no-op
  }
}

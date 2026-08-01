import type { ImportRecord, LoadedProject, ProjectEvent, ProjectMeta } from '../types';
import { StorageAdapter } from './adapter';
import { NotFoundStorageError } from './errors';

interface MemoryState {
  projects: Map<string, ProjectMeta>;
  events: Map<string, ProjectEvent[]>;
  media: Map<string, Blob>;
  imports: Map<string, ImportRecord>;
}

export interface MemoryFaults {
  /** 若设置，appendEvent/appendEvents 将以该错误 reject（用于注入故障） */
  appendError?: Error;
  /** 若设置，putMedia 将以该错误 reject */
  putMediaError?: Error;
  /** 若设置为数字 N，appendEvents 在写入第 N 条（0-based）后抛出 appendError，用于模拟批次中途失败 */
  failAfterEvents?: number;
}

/**
 * 内存存储适配器，用于单元测试与故障注入。
 * 同样在同一“事务”内分配全局递增 seq，模拟 IndexedDB 的行为。
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private state: MemoryState = {
    projects: new Map(),
    events: new Map(),
    media: new Map(),
    imports: new Map(),
  };

  public faults: MemoryFaults = {};

  async init(): Promise<void> {
    /* no-op */
  }

  async listProjects(): Promise<ProjectMeta[]> {
    return Array.from(this.state.projects.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
  }

  async loadProject(projectId: string): Promise<LoadedProject> {
    const meta = this.state.projects.get(projectId);
    if (!meta) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
    const events = [...(this.state.events.get(projectId) ?? [])].sort(
      (a, b) => a.seq - b.seq,
    );
    return {
      meta: structuredClone(meta),
      events: structuredClone(events),
      media: this.state.media.get(projectId) ?? null,
    };
  }

  async createProject(
    meta: ProjectMeta,
    event: ProjectEvent,
    media: Blob | null,
  ): Promise<void> {
    const eventWithSeq: ProjectEvent = { ...event, seq: 1 };
    this.state.projects.set(meta.id, structuredClone(meta));
    this.state.events.set(meta.id, [structuredClone(eventWithSeq)]);
    if (media) this.state.media.set(meta.id, media);
  }

  async appendEvent(projectId: string, event: ProjectEvent): Promise<number> {
    if (this.faults.appendError) throw this.faults.appendError;
    const list = this.state.events.get(projectId);
    if (!list) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
    const nextSeq = list.reduce((m, e) => Math.max(m, e.seq), 0) + 1;
    const stored: ProjectEvent = { ...event, seq: nextSeq };
    list.push(stored);
    const meta = this.state.projects.get(projectId);
    if (meta) {
      this.state.projects.set(projectId, { ...meta, updatedAt: Date.now() });
    }
    return nextSeq;
  }

  async appendEvents(projectId: string, events: ProjectEvent[]): Promise<number> {
    if (events.length === 0) {
      return (this.state.events.get(projectId) ?? []).length;
    }
    const list = this.state.events.get(projectId);
    if (!list) throw new NotFoundStorageError(`项目不存在: ${projectId}`);

    // 模拟事务：先计算要写入的内容，中途若注入故障则整体回滚
    const nextSeqStart = list.reduce((m, e) => Math.max(m, e.seq), 0) + 1;
    const toWrite: ProjectEvent[] = [];
    for (let i = 0; i < events.length; i++) {
      toWrite.push({ ...events[i], seq: nextSeqStart + i });
      if (
        this.faults.failAfterEvents !== undefined &&
        i >= this.faults.failAfterEvents &&
        this.faults.appendError
      ) {
        // 抛出且不写入任何记录，模拟批次原子回滚
        throw this.faults.appendError;
      }
    }
    if (this.faults.appendError && this.faults.failAfterEvents === undefined) {
      throw this.faults.appendError;
    }
    list.push(...toWrite);
    const meta = this.state.projects.get(projectId);
    if (meta) {
      this.state.projects.set(projectId, { ...meta, updatedAt: Date.now() });
    }
    return nextSeqStart;
  }

  async existingEventIds(projectId: string): Promise<Set<string>> {
    const list = this.state.events.get(projectId) ?? [];
    return new Set(list.map((e) => e.id));
  }

  async putMedia(projectId: string, media: Blob): Promise<void> {
    if (this.faults.putMediaError) throw this.faults.putMediaError;
    this.state.media.set(projectId, media);
    const meta = this.state.projects.get(projectId);
    if (meta) {
      this.state.projects.set(projectId, {
        ...meta,
        mediaPersisted: true,
        updatedAt: Date.now(),
      });
    }
  }

  async updateMeta(projectId: string, changes: Partial<ProjectMeta>): Promise<void> {
    const meta = this.state.projects.get(projectId);
    if (!meta) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
    this.state.projects.set(projectId, {
      ...meta,
      ...changes,
      updatedAt: Date.now(),
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    this.state.projects.delete(projectId);
    this.state.events.delete(projectId);
    this.state.media.delete(projectId);
    for (const [pkgId, rec] of this.state.imports) {
      if (rec.projectId === projectId) this.state.imports.delete(pkgId);
    }
  }

  async getImport(packageId: string): Promise<ImportRecord | null> {
    const rec = this.state.imports.get(packageId);
    return rec ? structuredClone(rec) : null;
  }

  async putImport(record: ImportRecord): Promise<void> {
    this.state.imports.set(record.packageId, structuredClone(record));
  }

  async deleteImport(packageId: string): Promise<void> {
    this.state.imports.delete(packageId);
  }

  async listPendingImports(): Promise<ImportRecord[]> {
    return Array.from(this.state.imports.values())
      .filter((r) => r.status === 'active' || r.status === 'paused')
      .map((r) => structuredClone(r));
  }

  async close(): Promise<void> {
    /* no-op */
  }

  /** 测试辅助：直接读取事件（不经过事件溯源重放） */
  _peekEvents(projectId: string): ProjectEvent[] {
    return structuredClone(this.state.events.get(projectId) ?? []);
  }
}

import { compareOps, type Operation } from './oplog';
import { reduce, type Conflict } from './reducer';
import type { ReviewPackage } from './reviewPackage';
import type {
  ImportLedger,
  OpRecord,
  StorageAdapter,
} from '../storage/StorageAdapter';

/**
 * Package importer / merger
 * -----------------------------------------------------------------------------
 * Merges a verified ReviewPackage into local storage by REPLAYING its op log
 * into the target project. Because the merge is "append these ops", every
 * existing invariant is preserved with zero extra machinery:
 *
 *   - the integer-microsecond time base and stable annotation ids ride along
 *     inside the ops untouched;
 *   - concurrent edits from the two crews surface through the reducer's baseRev
 *     rule as normal Conflicts (nothing silently overwritten);
 *   - re-importing the same package is idempotent because ops de-dup by opId.
 *
 * Large imports are chunked and RESUMABLE: after each committed chunk the
 * durable ImportLedger cursor advances in the SAME transaction (see
 * appendOpsBatch), so a pause, a full-storage abort, or a crash never leaves a
 * half-applied import — on resume we continue from the ledger's `applied`
 * cursor and skip anything already present.
 *
 * The importer NEVER touches IndexedDB directly; it goes through the unified
 * StorageAdapter, exactly like the rest of the app.
 */

export interface ImportProgress {
  checksum: string;
  source: string;
  targetProjectId: string;
  total: number;
  applied: number;
  status: 'idle' | 'running' | 'paused' | 'complete' | 'error';
  message?: string;
}

export interface ImportResult {
  status: 'complete' | 'paused' | 'error';
  applied: number;
  total: number;
  /** Conflicts requiring manual handling after the merge settled. */
  conflicts: Conflict[];
  message?: string;
}

export type ProgressListener = (p: ImportProgress) => void;

const DEFAULT_CHUNK = 200;

export class PackageImporter {
  private paused = false;
  private progress: ImportProgress;

  constructor(
    private readonly pkg: ReviewPackage,
    private readonly targetProjectId: string,
    private readonly storage: StorageAdapter,
    private readonly onProgress: ProgressListener,
    private readonly chunkSize: number = DEFAULT_CHUNK,
  ) {
    this.progress = {
      checksum: pkg.checksum,
      source: pkg.provenance.exportedBy,
      targetProjectId,
      total: pkg.ops.length,
      applied: 0,
      status: 'idle',
    };
  }

  /** Ask the running import to stop after the current chunk commits. */
  pause(): void {
    this.paused = true;
  }

  getProgress(): ImportProgress {
    return this.progress;
  }

  /**
   * Run (or resume) the import to completion or until paused. Safe to call
   * repeatedly: it reads the durable ledger to find where to continue and skips
   * ops already committed, so a second call after a pause simply carries on.
   */
  async run(): Promise<ImportResult> {
    this.paused = false;
    // Ops in canonical order so the resume cursor is meaningful and stable.
    const ordered = [...this.pkg.ops].sort(compareOps);

    // Resume from a prior ledger if one exists for this exact package.
    let ledger = await this.storage.getImportLedger(this.pkg.checksum);
    if (!ledger) {
      ledger = {
        checksum: this.pkg.checksum,
        targetProjectId: this.targetProjectId,
        total: ordered.length,
        applied: 0,
        source: this.pkg.provenance.exportedBy,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        status: 'in-progress',
      };
    }

    this.progress = {
      ...this.progress,
      applied: ledger.applied,
      total: ledger.total,
      status: 'running',
    };
    this.emit();

    try {
      for (let cursor = ledger.applied; cursor < ordered.length; cursor += this.chunkSize) {
        if (this.paused) {
          this.progress = { ...this.progress, status: 'paused' };
          this.emit();
          return {
            status: 'paused',
            applied: this.progress.applied,
            total: this.progress.total,
            conflicts: await this.currentConflicts(),
          };
        }

        const slice = ordered.slice(cursor, cursor + this.chunkSize);
        const records: OpRecord[] = slice.map((op) => ({
          projectId: this.targetProjectId,
          op: this.retarget(op),
        }));

        const nextApplied = Math.min(cursor + slice.length, ordered.length);
        const advanced: ImportLedger = {
          ...ledger,
          applied: nextApplied,
          updatedAt: Date.now(),
          status: nextApplied >= ordered.length ? 'complete' : 'in-progress',
        };

        // Atomic: ops + ledger cursor commit together, or neither does.
        await this.storage.appendOpsBatch(records, advanced);

        ledger = advanced;
        this.progress = { ...this.progress, applied: nextApplied, status: 'running' };
        this.emit();
      }

      // Fully applied — settle conflicts and clear the ledger.
      const conflicts = await this.currentConflicts();
      await this.storage.clearImportLedger(this.pkg.checksum);
      this.progress = { ...this.progress, status: 'complete' };
      this.emit();
      return {
        status: 'complete',
        applied: this.progress.applied,
        total: this.progress.total,
        conflicts,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.progress = { ...this.progress, status: 'error', message };
      this.emit();
      // The ledger still points at the last durably-committed cursor, so the
      // import can be resumed once the underlying condition (e.g. storage full)
      // is cleared. Nothing is half-applied.
      return {
        status: 'error',
        applied: this.progress.applied,
        total: this.progress.total,
        conflicts: await this.currentConflicts(),
        message,
      };
    }
  }

  /**
   * The package's project.create op names the ORIGINAL project id. When merging
   * into an existing local project with a different id, retarget project-scoped
   * ops onto the local id so they fold into the right log. Ops carry their own
   * opId/seq/origin, so identity, ordering, and provenance are preserved.
   */
  private retarget(op: Operation): Operation {
    if (op.kind === 'project.create' && op.projectId !== this.targetProjectId) {
      return { ...op, projectId: this.targetProjectId };
    }
    return op;
  }

  private async currentConflicts(): Promise<Conflict[]> {
    const log = await this.storage.readLog(this.targetProjectId);
    return reduce(log).conflicts;
  }

  private emit(): void {
    this.onProgress(this.progress);
  }
}

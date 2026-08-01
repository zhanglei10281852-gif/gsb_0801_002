import { compareOps, type Operation } from './oplog';
import { reduce, type Conflict } from './reducer';
import type { ReviewPackage } from './reviewPackage';
import {
  analyzeMerge,
  diffMergedAgainstApproved,
  type ApprovedDiffResult,
  type MergeAnalysis,
} from './lineage';
import { newId } from './ids';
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
  /** How the package related to local history (branch, fast-forward, …). */
  analysis?: MergeAnalysis;
  /** Diff of the merged result vs the current approved snapshot, if any. */
  approvedDiff?: ApprovedDiffResult;
  message?: string;
}

export type ProgressListener = (p: ImportProgress) => void;

const DEFAULT_CHUNK = 200;

export class PackageImporter {
  private paused = false;
  private progress: ImportProgress;
  private analysis: MergeAnalysis | null = null;

  constructor(
    private readonly pkg: ReviewPackage,
    private readonly targetProjectId: string,
    private readonly storage: StorageAdapter,
    private readonly onProgress: ProgressListener,
    private readonly chunkSize: number = DEFAULT_CHUNK,
    /** Identity used to author the lineage.mark op recorded after merge. */
    private readonly mergedBy: { origin: string; author: string } = {
      origin: 'importer',
      author: 'importer',
    },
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

  /** The merge classification computed at the start of the run (if any). */
  getAnalysis(): MergeAnalysis | null {
    return this.analysis;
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

    // Classify the package against our CURRENT local history BEFORE merging, so
    // a branch built from an older version is recognised via the genealogy and
    // handled as a branch merge rather than an overwrite.
    if (!this.analysis) {
      const localLog = await this.storage.readLog(this.targetProjectId);
      const { project: localProject } = reduce(localLog);
      this.analysis = analyzeMerge(localProject, localLog, this.pkg);
    }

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
            analysis: this.analysis ?? undefined,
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

      // All package ops are applied. Record the merge in the genealogy so future
      // packages can find THIS as a common ancestor. Idempotent by opId, and it
      // never overwrites project content — it only appends a lineage marker.
      await this.recordLineageMerge();

      // Settle conflicts + diff the merged result against the current approved
      // snapshot, so the user sees exactly what the branch changed relative to
      // what was approved (approved content itself is never rewritten).
      const mergedLog = await this.storage.readLog(this.targetProjectId);
      const conflicts = reduce(mergedLog).conflicts;
      const approvedDiff = diffMergedAgainstApproved(mergedLog);
      await this.storage.clearImportLedger(this.pkg.checksum);
      this.progress = { ...this.progress, status: 'complete' };
      this.emit();
      return {
        status: 'complete',
        applied: this.progress.applied,
        total: this.progress.total,
        conflicts,
        analysis: this.analysis ?? undefined,
        approvedDiff,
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
        analysis: this.analysis ?? undefined,
        message,
      };
    }
  }

  /**
   * Append a lineage.mark op recording that we merged this package. Uses the
   * batch primitive so it lands atomically and de-dups by opId on replay. The
   * op's seq is placed after everything currently in the log to keep order.
   */
  private async recordLineageMerge(): Promise<void> {
    const log = await this.storage.readLog(this.targetProjectId);
    // Skip if we already recorded this merge (idempotent resume/re-import).
    const alreadyMarked = log.some(
      (o) => o.kind === 'lineage.mark' && o.packageId === this.pkg.lineage.packageId,
    );
    if (alreadyMarked) return;
    const maxSeq = log.reduce((m, o) => Math.max(m, o.seq), 0);
    const markOp: Operation = {
      kind: 'lineage.mark',
      opId: newId(),
      seq: maxSeq + 1,
      origin: this.mergedBy.origin,
      author: this.mergedBy.author,
      ts: Date.now(),
      packageId: this.pkg.lineage.packageId,
      parents: [...this.pkg.lineage.parents],
      frontierOpIds: this.pkg.ops.map((o) => o.opId),
      role: 'merge',
    };
    const ledger: ImportLedger = {
      checksum: this.pkg.checksum,
      targetProjectId: this.targetProjectId,
      total: this.pkg.ops.length,
      applied: this.pkg.ops.length,
      source: this.pkg.provenance.exportedBy,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      status: 'complete',
    };
    await this.storage.appendOpsBatch(
      [{ projectId: this.targetProjectId, op: markOp }],
      ledger,
    );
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

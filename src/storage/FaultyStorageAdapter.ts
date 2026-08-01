import type { Operation } from '../core/oplog';
import {
  StorageError,
  type ImportLedger,
  type OpRecord,
  type ProjectSummary,
  type StorageAdapter,
  type StoredMediaBlob,
} from './StorageAdapter';

/**
 * Fault-injecting StorageAdapter wrapper.
 * -----------------------------------------------------------------------------
 * Wraps any real adapter and can be told to fail specific operations. This is
 * how tests exercise the "crash mid-write", "quota exceeded" and "storage
 * unavailable" paths deterministically — without it we could not prove that a
 * torn write never yields half an annotation, because we could never reliably
 * force the tear. The UI is decoupled from this: it only sees the StorageError.
 */

export interface FaultPlan {
  /** Fail the Nth appendOp (1-based). Use with `failOnceCode`. */
  failAppendOnCall?: number;
  /** Fail every appendOp until cleared. */
  failAllAppends?: boolean;
  /** Error code to throw for injected append failures. */
  appendErrorCode?: StorageError['code'];
  /** Fail putMediaBlob with this code. */
  mediaErrorCode?: StorageError['code'];
  /** Fail the Nth appendOpsBatch call (1-based) — models a crash mid-import. */
  failBatchOnCall?: number;
  /** Error code for injected batch failures. */
  batchErrorCode?: StorageError['code'];
}

export class FaultyStorageAdapter implements StorageAdapter {
  private appendCalls = 0;
  private batchCalls = 0;
  public plan: FaultPlan = {};

  constructor(private readonly inner: StorageAdapter) {}

  /** Reset counters and clear the fault plan. */
  clearFaults(): void {
    this.plan = {};
    this.appendCalls = 0;
    this.batchCalls = 0;
  }

  init(): Promise<void> {
    return this.inner.init();
  }

  listProjects(): Promise<ProjectSummary[]> {
    return this.inner.listProjects();
  }

  async appendOp(projectId: string, op: Operation): Promise<void> {
    this.appendCalls += 1;
    const shouldFail =
      this.plan.failAllAppends === true ||
      this.plan.failAppendOnCall === this.appendCalls;
    if (shouldFail) {
      throw new StorageError(
        this.plan.appendErrorCode ?? 'quota-exceeded',
        `Injected append failure on call #${this.appendCalls}`,
      );
    }
    return this.inner.appendOp(projectId, op);
  }

  readLog(projectId: string): Promise<Operation[]> {
    return this.inner.readLog(projectId);
  }

  async appendOpsBatch(records: OpRecord[], ledger: ImportLedger): Promise<number> {
    this.batchCalls += 1;
    if (this.plan.failBatchOnCall === this.batchCalls) {
      // Simulate an aborted transaction: nothing is committed, so the ledger
      // stays where it was and the importer can safely resume.
      throw new StorageError(
        this.plan.batchErrorCode ?? 'quota-exceeded',
        `Injected batch failure on call #${this.batchCalls}`,
      );
    }
    return this.inner.appendOpsBatch(records, ledger);
  }

  getImportLedger(checksum: string): Promise<ImportLedger | null> {
    return this.inner.getImportLedger(checksum);
  }

  clearImportLedger(checksum: string): Promise<void> {
    return this.inner.clearImportLedger(checksum);
  }

  existingOpIds(projectId: string, opIds: string[]): Promise<Set<string>> {
    return this.inner.existingOpIds(projectId, opIds);
  }

  async putMediaBlob(record: StoredMediaBlob): Promise<void> {
    if (this.plan.mediaErrorCode) {
      throw new StorageError(this.plan.mediaErrorCode, 'Injected media failure');
    }
    return this.inner.putMediaBlob(record);
  }

  getMediaBlob(projectId: string, mediaId: string): Promise<StoredMediaBlob | null> {
    return this.inner.getMediaBlob(projectId, mediaId);
  }

  deleteProject(projectId: string): Promise<void> {
    return this.inner.deleteProject(projectId);
  }

  estimate(): Promise<{ usage: number; quota: number } | null> {
    return this.inner.estimate();
  }

  close(): void {
    this.inner.close();
  }
}

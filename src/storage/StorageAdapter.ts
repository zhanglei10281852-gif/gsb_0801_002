import type { Operation } from '../core/oplog';

/**
 * Storage adapter contract
 * -----------------------------------------------------------------------------
 * The UI layer NEVER talks to IndexedDB (or any concrete backend) directly.
 * Everything persistable flows through this interface, which lets us:
 *   - swap the IndexedDB implementation for another engine later,
 *   - inject faults deterministically in tests (see FaultyStorageAdapter),
 *   - keep a clean seam for the "storage full" / "unavailable" UI states.
 *
 * The unit of durability is a single Operation append (see oplog.ts). The
 * adapter guarantees that `appendOp` is atomic: it either fully commits one op
 * or throws, never persisting a partial record. That is the property that lets
 * replay recover without ever seeing "half an annotation".
 */

export interface ProjectSummary {
  id: string;
  name: string;
  createdAt: number;
  /** Number of ops in the log — cheap health signal for the project list. */
  opCount: number;
  updatedAt: number;
}

/**
 * Durable record of an in-flight package import, so a large import can be
 * paused (or interrupted by a crash) and resumed later without re-applying ops
 * already committed. The ledger is keyed by the package checksum, which makes
 * re-importing the same package idempotent: we recognise it and continue from
 * where we left off instead of starting over.
 */
export interface ImportLedger {
  /** Package checksum — stable id for this import job. */
  checksum: string;
  targetProjectId: string;
  /** Total ops in the package. */
  total: number;
  /** How many ops have been durably committed so far. */
  applied: number;
  /** Provenance/source label for the UI. */
  source: string;
  createdAt: number;
  updatedAt: number;
  status: 'in-progress' | 'complete';
}

/** A single op to append during import, carried with the project it targets. */
export interface OpRecord {
  projectId: string;
  op: Operation;
}


/** Opaque blob envelope for the user's local media (never uploaded). */
export interface StoredMediaBlob {
  projectId: string;
  mediaId: string;
  name: string;
  mime: string;
  size: number;
  lastModified: number;
  /** The raw bytes, kept locally in the browser only. */
  blob: Blob;
}

/** Distinguishes recoverable storage conditions the UI must surface. */
export type StorageErrorCode =
  | 'quota-exceeded'
  | 'unavailable'
  | 'not-found'
  | 'corrupt'
  | 'unknown';

export class StorageError extends Error {
  constructor(
    public readonly code: StorageErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'StorageError';
  }
}

export interface StorageAdapter {
  /** Resolve once the backend is ready (schema created, etc). */
  init(): Promise<void>;

  listProjects(): Promise<ProjectSummary[]>;

  /**
   * Append one operation atomically to a project's log. Implementations MUST
   * NOT persist a partial op; on failure they throw a StorageError and leave
   * the log unchanged. Returns nothing — seq is assigned by the caller.
   */
  appendOp(projectId: string, op: Operation): Promise<void>;

  /** Read the full, ordered op log for a project. */
  readLog(projectId: string): Promise<Operation[]>;

  /**
   * Atomically append a BATCH of ops in one transaction, and advance an import
   * ledger by the same amount — all-or-nothing. This is the primitive that
   * makes package import resumable and crash-safe: a chunk of ops plus the
   * ledger cursor either fully commit together or not at all, so an interrupted
   * import never leaves the log and the progress counter out of sync, and never
   * leaves a half-written op. Ops already present (by opId) are skipped, which
   * makes re-importing the same package idempotent.
   *
   * Returns the number of ops newly committed (excludes idempotent skips).
   */
  appendOpsBatch(records: OpRecord[], ledger: ImportLedger): Promise<number>;

  /** Read an import ledger by package checksum, or null if none exists. */
  getImportLedger(checksum: string): Promise<ImportLedger | null>;

  /** Remove a finished/abandoned import ledger. */
  clearImportLedger(checksum: string): Promise<void>;

  /** Which opIds (from the given set) are already present for a project. */
  existingOpIds(projectId: string, opIds: string[]): Promise<Set<string>>;


  /** Store the local media bytes for a project (local only, never uploaded). */
  putMediaBlob(record: StoredMediaBlob): Promise<void>;

  /** Retrieve the stored media bytes, or null if missing/evicted. */
  getMediaBlob(projectId: string, mediaId: string): Promise<StoredMediaBlob | null>;

  /** Delete a project and all its ops + media. */
  deleteProject(projectId: string): Promise<void>;

  /** Best-effort storage usage estimate for the "storage full" UI. */
  estimate(): Promise<{ usage: number; quota: number } | null>;

  /** Free any held resources (connections, channels). */
  close(): void;
}

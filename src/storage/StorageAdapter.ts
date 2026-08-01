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

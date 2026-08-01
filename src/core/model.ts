import type { Micros } from './micros';

/**
 * Domain model
 * -----------------------------------------------------------------------------
 * These are the *materialized* shapes that the UI renders. They are never
 * written to storage directly; instead they are the result of reducing an
 * append-only log of operations (see oplog.ts / reducer.ts). Keeping the read
 * model separate from the write model is what makes crash recovery clean: a
 * torn write can leave at most one un-applied op, never a half-mutated entity.
 */

export type AnnotationStatus = 'open' | 'in-progress' | 'resolved' | 'wont-fix';

export const ANNOTATION_STATUSES: readonly AnnotationStatus[] = [
  'open',
  'in-progress',
  'resolved',
  'wont-fix',
];

export interface Annotation {
  /**
   * Stable identity. Assigned once at creation and NEVER reused by any other
   * record, even after this annotation is deleted (see IdAllocator). This is
   * the anchor that operations target.
   */
  id: string;
  /** Region start, canonical integer micros as decimal string. */
  start: Micros;
  /** Region end, canonical integer micros as decimal string. end >= start. */
  end: Micros;
  author: string;
  status: AnnotationStatus;
  tags: string[];
  body: string;
  /**
   * Monotonic per-annotation revision. Every applied mutation bumps this by 1.
   * Update operations declare the base rev they observed; a mismatch on replay
   * is a concurrency conflict (see conflicts).
   */
  rev: number;
  /** Creation + last-update wall clocks (ms epoch) for display/audit. */
  createdAt: number;
  updatedAt: number;
  /** True once soft-deleted. Kept in the log so the id is never resurrected. */
  deleted: boolean;
}

export interface MediaRef {
  /** Stable id for the media binding within the project. */
  id: string;
  /** Original file name chosen by the user (for display only). */
  name: string;
  /** MIME type reported by the browser, e.g. "video/mp4". */
  mime: string;
  /** File size in bytes (for the "media invalid / changed" heuristic). */
  size: number;
  /** Last-modified epoch ms (for the "media changed" heuristic). */
  lastModified: number;
  /** Total media duration in canonical micros, filled in once metadata loads. */
  durationMicros: Micros | null;
  kind: 'video' | 'audio';
}

/**
 * An immutable approval snapshot: a frozen, deep copy of the annotations (and
 * media ref) at the moment of approval. Once created it is NEVER mutated by
 * later ops — subsequent edits form new revisions on the live project, and the
 * snapshot remains a traceable record of exactly what was approved. Withdrawing
 * an approval flips `withdrawn` but keeps the frozen content for the audit
 * trail. All time points inside remain canonical integer micros.
 */
export interface ApprovalSnapshot {
  id: string;
  label: string;
  note: string;
  approvedBy: string;
  approvedAt: number;
  /** The appliedSeq frontier this snapshot froze. */
  basedOnSeq: number;
  /** Deep-frozen copy of the annotations at approval time. */
  annotations: Record<string, Annotation>;
  /** Frozen media ref (or null). */
  media: MediaRef | null;
  withdrawn: boolean;
  withdrawnBy: string | null;
  withdrawnAt: number | null;
  withdrawNote: string | null;
}

/** One recorded package in the project's genealogy (see LineageMarkOp). */
export interface LineageEntry {
  packageId: string;
  parents: string[];
  frontierOpIds: string[];
  role: 'export' | 'merge';
  at: number;
  by: string;
}

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  media: MediaRef | null;
  /** Last known playhead position, canonical micros. Persisted for restore. */
  playhead: Micros;
  annotations: Record<string, Annotation>;
  /** Highest op sequence number folded into this materialized state. */
  appliedSeq: number;
  /** Approval snapshots in creation order (immutable once approved). */
  approvals: ApprovalSnapshot[];
  /** Accumulated package genealogy for lineage-aware branch merges. */
  lineage: LineageEntry[];
}

export function emptyProject(id: string, name: string, createdAt: number): Project {
  return {
    id,
    name,
    createdAt,
    media: null,
    playhead: '0',
    annotations: {},
    appliedSeq: 0,
    approvals: [],
    lineage: [],
  };
}

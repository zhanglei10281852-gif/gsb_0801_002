import type { Micros } from './micros';
import type { Annotation, AnnotationStatus, MediaRef } from './model';

/**
 * Operation log (write model)
 * -----------------------------------------------------------------------------
 * Every user edit is expressed as a single Operation that is appended
 * atomically to a per-project log. Ops are the ONLY thing ever written for a
 * mutation; the materialized Project (model.ts) is always derived by folding
 * the log. Properties that give us the guarantees the brief asks for:
 *
 *   - Atomic recovery: one op = one storage write. A crash leaves the log with
 *     either N or N+1 complete ops, never a half-written annotation. On reopen
 *     we replay whatever fully-committed ops exist.
 *
 *   - Concurrency: mutation ops carry `baseRev`, the annotation revision the
 *     author observed. When two windows edit the same annotation, replaying
 *     the second op detects baseRev != current rev and produces a Conflict
 *     rather than silently overwriting (no last-writer-wins).
 *
 *   - Provenance: every op records `origin` (which window/session authored it)
 *     and `author`, so a surfaced conflict can say where it came from.
 */

export type OpKind =
  | 'project.create'
  | 'media.attach'
  | 'media.duration'
  | 'playhead.set'
  | 'annotation.create'
  | 'annotation.update'
  | 'annotation.delete'
  | 'conflict.resolve'
  | 'approval.create'
  | 'approval.withdraw'
  | 'lineage.mark';

interface BaseOp {
  /** Globally unique op id (uuid). Enables idempotent de-dup across windows. */
  opId: string;
  /**
   * Per-project monotonically increasing sequence number. Assigned by the
   * store at append time; defines total order for replay. Lamport-style: a
   * window always picks max(seen)+1 so cross-window merges stay ordered.
   */
  seq: number;
  /** Session/window id that authored this op. */
  origin: string;
  /** Human author attributed to the change. */
  author: string;
  /** Wall clock (ms epoch) when authored. */
  ts: number;
}

export interface ProjectCreateOp extends BaseOp {
  kind: 'project.create';
  projectId: string;
  projectName: string;
}

export interface MediaAttachOp extends BaseOp {
  kind: 'media.attach';
  media: {
    id: string;
    name: string;
    mime: string;
    size: number;
    lastModified: number;
    kind: 'video' | 'audio';
  };
}

export interface MediaDurationOp extends BaseOp {
  kind: 'media.duration';
  mediaId: string;
  durationMicros: Micros;
}

export interface PlayheadSetOp extends BaseOp {
  kind: 'playhead.set';
  position: Micros;
}

export interface AnnotationCreateOp extends BaseOp {
  kind: 'annotation.create';
  annotationId: string;
  start: Micros;
  end: Micros;
  status: AnnotationStatus;
  tags: string[];
  body: string;
}

/** Fields an update may change; all optional so an op is a minimal delta. */
export interface AnnotationPatch {
  start?: Micros;
  end?: Micros;
  status?: AnnotationStatus;
  tags?: string[];
  body?: string;
}

export interface AnnotationUpdateOp extends BaseOp {
  kind: 'annotation.update';
  annotationId: string;
  /** Revision the author saw before editing. Used for conflict detection. */
  baseRev: number;
  patch: AnnotationPatch;
}

export interface AnnotationDeleteOp extends BaseOp {
  kind: 'annotation.delete';
  annotationId: string;
  baseRev: number;
}

/**
 * Records the human resolution of a previously-surfaced conflict. Applying it
 * clears the conflict and, when `apply` is a patch, writes the chosen values on
 * top of the current revision (so the losing op is not silently dropped — its
 * intent is either merged in or explicitly discarded by the user).
 */
export interface ConflictResolveOp extends BaseOp {
  kind: 'conflict.resolve';
  /** The op that lost the race and became a conflict. */
  conflictOpId: string;
  annotationId: string;
  /** 'keep-current' discards the losing change; 'apply' writes `patch`. */
  resolution: 'keep-current' | 'apply';
  patch?: AnnotationPatch;
}

/**
 * Freezes a traceable approval snapshot. The frozen CONTENT (annotations +
 * media) is captured on the authoring machine at approval time and carried
 * INSIDE this op. The reducer stores that payload verbatim rather than
 * re-deriving it from replay position — so the snapshot is truly immutable and
 * independent of later merges (a package built from an older version, merged in
 * afterwards, can never retroactively alter what was approved). Anchored to
 * `basedOnSeq` for traceability back to the log frontier at approval.
 */
export interface ApprovalCreateOp extends BaseOp {
  kind: 'approval.create';
  /** Stable id for this approval, never reused. */
  approvalId: string;
  /** Human label, e.g. "v1 现场初审". */
  label: string;
  /** Optional note from the approver. */
  note: string;
  /** The appliedSeq frontier this approval freezes. */
  basedOnSeq: number;
  /** Immutable frozen content captured at approval time (canonical micros). */
  annotations: Record<string, Annotation>;
  media: MediaRef | null;
}

/** Marks a previously-created approval as withdrawn (kept for traceability). */
export interface ApprovalWithdrawOp extends BaseOp {
  kind: 'approval.withdraw';
  approvalId: string;
  note: string;
}

/**
 * Records package lineage so a receiving machine can identify the common
 * ancestor of an incoming package built from an older version, and merge it as
 * a branch instead of overwriting. Appended when a project is exported (self
 * lineage) and when a foreign package is merged (records the merged package's
 * id + its parents). The accumulated set of package ids forms the "package
 * genealogy" the brief refers to.
 */
export interface LineageMarkOp extends BaseOp {
  kind: 'lineage.mark';
  /** The package id being recorded. */
  packageId: string;
  /** Package ids this package descends from (its known ancestors). */
  parents: string[];
  /** The op frontier the package captured (opIds it contained). */
  frontierOpIds: string[];
  /** 'export' = we produced it; 'merge' = we merged a foreign package. */
  role: 'export' | 'merge';
}

export type Operation =
  | ProjectCreateOp
  | MediaAttachOp
  | MediaDurationOp
  | PlayheadSetOp
  | AnnotationCreateOp
  | AnnotationUpdateOp
  | AnnotationDeleteOp
  | ConflictResolveOp
  | ApprovalCreateOp
  | ApprovalWithdrawOp
  | LineageMarkOp;

export function isMutationWithBaseRev(
  op: Operation,
): op is AnnotationUpdateOp | AnnotationDeleteOp {
  return op.kind === 'annotation.update' || op.kind === 'annotation.delete';
}

/**
 * Deterministic total order for replay. Primary key is the Lamport seq; ties
 * (two windows that independently chose the same seq) break on ts, then on the
 * origin string. Because it never depends on wall-clock delivery order, every
 * window that has seen the same set of ops reduces to byte-identical state.
 */
export function compareOps(a: Operation, b: Operation): number {
  if (a.seq !== b.seq) return a.seq - b.seq;
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.origin !== b.origin) return a.origin < b.origin ? -1 : 1;
  return a.opId < b.opId ? -1 : a.opId > b.opId ? 1 : 0;
}

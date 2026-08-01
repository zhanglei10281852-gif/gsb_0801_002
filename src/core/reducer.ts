import {
  type Annotation,
  type Project,
  emptyProject,
} from './model';
import { type Operation, compareOps } from './oplog';
import { clamp, gte, parseMicros, ZERO, type Micros } from './micros';

/**
 * Reducer + conflict engine
 * -----------------------------------------------------------------------------
 * `reduce(ops)` folds an ordered operation log into a materialized Project plus
 * the set of unresolved Conflicts. This is a PURE function: given the same log
 * it always yields the same state, which is what makes both crash recovery and
 * cross-window merge deterministic.
 *
 * Conflict rule (annotation.update / annotation.delete):
 *   Each op declares `baseRev` — the annotation revision its author observed.
 *   When we apply the op, if the annotation's *current* rev no longer equals
 *   baseRev, another op already advanced it. We do NOT apply the losing op
 *   (no silent overwrite, no last-writer-wins). Instead we emit a Conflict
 *   describing both sides so the user can resolve it explicitly.
 */

export interface ConflictSide {
  opId: string;
  origin: string;
  author: string;
  ts: number;
}

export interface Conflict {
  /** The op that could not be applied because the base rev moved. */
  opId: string;
  annotationId: string;
  kind: 'annotation.update' | 'annotation.delete';
  /** The revision the losing author based their edit on. */
  baseRev: number;
  /** The revision that actually won the race. */
  currentRev: number;
  /** Who authored the losing change. */
  losing: ConflictSide;
  /** Who authored the change that currently holds the annotation. */
  winning: ConflictSide;
  /** The delta the losing author wanted (for update). */
  attempted?: Partial<Annotation>;
  /** For delete conflicts. */
  attemptedDelete?: boolean;
}

export interface ReduceResult {
  project: Project | null;
  conflicts: Conflict[];
  /** Highest seq observed in the log (used to seed the next op's seq). */
  maxSeq: number;
}

function normalizeRegion(start: Micros, end: Micros): { start: Micros; end: Micros } {
  const s = parseMicros(start);
  const e = parseMicros(end);
  // Guarantee end >= start; swap if a caller inverted the region.
  return gte(e, s) ? { start: s, end: e } : { start: e, end: s };
}

export function reduce(ops: readonly Operation[]): ReduceResult {
  let project: Project | null = null;
  const conflicts: Conflict[] = [];
  // Tracks provenance of the op that currently "owns" each annotation revision,
  // so a later conflict can name the winning side.
  const revOwner = new Map<string, ConflictSide>();
  let maxSeq = 0;

  const sorted = [...ops].sort(compareOps);

  for (const op of sorted) {
    maxSeq = Math.max(maxSeq, op.seq);

    switch (op.kind) {
      case 'project.create': {
        if (!project) {
          project = emptyProject(op.projectId, op.projectName, op.ts);
        }
        break;
      }
      case 'media.attach': {
        if (!project) break;
        project.media = {
          id: op.media.id,
          name: op.media.name,
          mime: op.media.mime,
          size: op.media.size,
          lastModified: op.media.lastModified,
          kind: op.media.kind,
          durationMicros: null,
        };
        // Attaching new media invalidates a stale playhead.
        project.playhead = ZERO;
        break;
      }
      case 'media.duration': {
        if (!project?.media || project.media.id !== op.mediaId) break;
        project.media.durationMicros = parseMicros(op.durationMicros);
        break;
      }
      case 'playhead.set': {
        if (!project) break;
        const max = project.media?.durationMicros ?? null;
        project.playhead = max ? clamp(op.position, ZERO, max) : parseMicros(op.position);
        break;
      }
      case 'annotation.create': {
        if (!project) break;
        // Ids are never reused, so a create for an existing id is a no-op replay.
        if (project.annotations[op.annotationId]) break;
        const { start, end } = normalizeRegion(op.start, op.end);
        const ann: Annotation = {
          id: op.annotationId,
          start,
          end,
          author: op.author,
          status: op.status,
          tags: [...op.tags],
          body: op.body,
          rev: 1,
          createdAt: op.ts,
          updatedAt: op.ts,
          deleted: false,
        };
        project.annotations[op.annotationId] = ann;
        revOwner.set(op.annotationId, sideOf(op));
        break;
      }
      case 'annotation.update': {
        if (!project) break;
        const ann = project.annotations[op.annotationId];
        if (!ann || ann.deleted) break;
        if (ann.rev !== op.baseRev) {
          conflicts.push(makeConflict(op, ann, revOwner.get(op.annotationId)));
          break;
        }
        applyPatch(ann, op.patch);
        ann.rev += 1;
        ann.updatedAt = op.ts;
        ann.author = op.author;
        revOwner.set(op.annotationId, sideOf(op));
        break;
      }
      case 'annotation.delete': {
        if (!project) break;
        const ann = project.annotations[op.annotationId];
        if (!ann || ann.deleted) break;
        if (ann.rev !== op.baseRev) {
          conflicts.push(makeConflict(op, ann, revOwner.get(op.annotationId)));
          break;
        }
        ann.deleted = true;
        ann.rev += 1;
        ann.updatedAt = op.ts;
        revOwner.set(op.annotationId, sideOf(op));
        break;
      }
      case 'conflict.resolve': {
        if (!project) break;
        // Remove the conflict this op addresses.
        const idx = conflicts.findIndex((c) => c.opId === op.conflictOpId);
        if (idx >= 0) conflicts.splice(idx, 1);
        if (op.resolution === 'apply' && op.patch) {
          const ann = project.annotations[op.annotationId];
          if (ann && !ann.deleted) {
            applyPatch(ann, op.patch);
            ann.rev += 1;
            ann.updatedAt = op.ts;
            ann.author = op.author;
            revOwner.set(op.annotationId, sideOf(op));
          }
        }
        break;
      }
      case 'approval.create': {
        if (!project) break;
        // Idempotent replay guard.
        if (project.approvals.some((a) => a.id === op.approvalId)) break;
        // Freeze the content the APPROVER captured at approval time, carried on
        // the op itself — NOT re-derived from replay position. This is what makes
        // the snapshot truly immutable: a package built from an older version and
        // merged in afterwards may carry ops with a lower Lamport seq that sort
        // BEFORE this approval, but they can never retroactively alter what was
        // frozen, because the frozen bytes travel inside the op. The deep copy is
        // deep-frozen so any accidental rewrite of approved content throws.
        const frozenAnnotations = deepCloneAnnotations(op.annotations);
        project.approvals.push({
          id: op.approvalId,
          label: op.label,
          note: op.note,
          approvedBy: op.author,
          approvedAt: op.ts,
          basedOnSeq: op.basedOnSeq,
          annotations: deepFreeze(frozenAnnotations),
          media: op.media ? deepFreeze({ ...op.media }) : null,
          withdrawn: false,
          withdrawnBy: null,
          withdrawnAt: null,
          withdrawNote: null,
        });
        break;
      }
      case 'approval.withdraw': {
        if (!project) break;
        const snap = project.approvals.find((a) => a.id === op.approvalId);
        if (snap && !snap.withdrawn) {
          // Flip the flag but keep the frozen content for traceability.
          snap.withdrawn = true;
          snap.withdrawnBy = op.author;
          snap.withdrawnAt = op.ts;
          snap.withdrawNote = op.note;
        }
        break;
      }
      case 'lineage.mark': {
        if (!project) break;
        // Idempotent: one entry per (packageId, role).
        if (
          project.lineage.some(
            (l) => l.packageId === op.packageId && l.role === op.role,
          )
        ) {
          break;
        }
        project.lineage.push({
          packageId: op.packageId,
          parents: [...op.parents],
          frontierOpIds: [...op.frontierOpIds],
          role: op.role,
          at: op.ts,
          by: op.author,
        });
        break;
      }
    }

    if (project) project.appliedSeq = op.seq;
  }

  return { project, conflicts, maxSeq };
}

function deepCloneAnnotations(
  annotations: Record<string, Annotation>,
): Record<string, Annotation> {
  const out: Record<string, Annotation> = {};
  for (const [id, a] of Object.entries(annotations)) {
    out[id] = { ...a, tags: [...a.tags] };
  }
  return out;
}

/**
 * Recursively freeze an object graph. Applied to approval snapshots so any
 * accidental attempt to rewrite approved content throws in dev (strict mode)
 * instead of silently corrupting the audit trail. Only plain objects/arrays are
 * traversed; primitive leaves need no freezing.
 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function applyPatch(ann: Annotation, patch: Partial<Annotation> | undefined): void {
  if (!patch) return;
  if (patch.start !== undefined || patch.end !== undefined) {
    const { start, end } = normalizeRegion(
      patch.start ?? ann.start,
      patch.end ?? ann.end,
    );
    ann.start = start;
    ann.end = end;
  }
  if (patch.status !== undefined) ann.status = patch.status;
  if (patch.tags !== undefined) ann.tags = [...patch.tags];
  if (patch.body !== undefined) ann.body = patch.body;
}

function sideOf(op: Operation): ConflictSide {
  return { opId: op.opId, origin: op.origin, author: op.author, ts: op.ts };
}

function makeConflict(
  op: Extract<Operation, { baseRev: number }>,
  ann: Annotation,
  winning: ConflictSide | undefined,
): Conflict {
  const base: Conflict = {
    opId: op.opId,
    annotationId: op.annotationId,
    kind: op.kind,
    baseRev: op.baseRev,
    currentRev: ann.rev,
    losing: sideOf(op),
    winning: winning ?? {
      opId: '(unknown)',
      origin: '(unknown)',
      author: ann.author,
      ts: ann.updatedAt,
    },
  };
  if (op.kind === 'annotation.update') {
    base.attempted = { ...op.patch };
  } else {
    base.attemptedDelete = true;
  }
  return base;
}

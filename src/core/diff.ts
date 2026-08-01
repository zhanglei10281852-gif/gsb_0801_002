import type { Annotation, AnnotationStatus } from './model';
import { eq, type Micros } from './micros';

/**
 * Version comparison (diff)
 * -----------------------------------------------------------------------------
 * Compares two sets of annotations — typically an approved snapshot ("base")
 * against the current live project ("target"), or one snapshot against another.
 * Annotations are matched by their STABLE id (see ids.ts), so a diff tracks the
 * same logical note across revisions regardless of ordering.
 *
 * Every time position that appears in a diff (region start/end) is a canonical
 * integer-microsecond string, exactly as stored — comparisons use the micros
 * helpers (bigint), never float seconds, so a region is reported changed only
 * when its exact microsecond bounds change.
 */

export type FieldName = 'start' | 'end' | 'status' | 'tags' | 'body';

export interface FieldChange {
  field: FieldName;
  /** Canonical micros for start/end; string/tags otherwise. */
  before: Micros | AnnotationStatus | string | string[];
  after: Micros | AnnotationStatus | string | string[];
}

export interface AnnotationDiff {
  id: string;
  kind: 'added' | 'removed' | 'modified';
  /** The base-side annotation (null for added). */
  base: Annotation | null;
  /** The target-side annotation (null for removed). */
  target: Annotation | null;
  /** Field-level changes (only for `modified`). */
  changes: FieldChange[];
}

export interface VersionDiff {
  added: AnnotationDiff[];
  removed: AnnotationDiff[];
  modified: AnnotationDiff[];
  /** True when the two versions are identical in annotation content. */
  identical: boolean;
}

/** Consider only live (non-deleted) annotations for comparison. */
function liveMap(annotations: Record<string, Annotation>): Map<string, Annotation> {
  const m = new Map<string, Annotation>();
  for (const a of Object.values(annotations)) {
    if (!a.deleted) m.set(a.id, a);
  }
  return m;
}

function tagsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

/** Compute the field-level changes between two versions of one annotation. */
function fieldChanges(base: Annotation, target: Annotation): FieldChange[] {
  const changes: FieldChange[] = [];
  // Region bounds compared as exact micros (bigint), never float seconds.
  if (!eq(base.start, target.start)) {
    changes.push({ field: 'start', before: base.start, after: target.start });
  }
  if (!eq(base.end, target.end)) {
    changes.push({ field: 'end', before: base.end, after: target.end });
  }
  if (base.status !== target.status) {
    changes.push({ field: 'status', before: base.status, after: target.status });
  }
  if (!tagsEqual(base.tags, target.tags)) {
    changes.push({ field: 'tags', before: [...base.tags], after: [...target.tags] });
  }
  if (base.body !== target.body) {
    changes.push({ field: 'body', before: base.body, after: target.body });
  }
  return changes;
}

/**
 * Diff `target` against `base`. Result groups annotations that were added
 * (present only in target), removed (present only in base), or modified
 * (present in both with differing fields).
 */
export function diffAnnotations(
  base: Record<string, Annotation>,
  target: Record<string, Annotation>,
): VersionDiff {
  const baseMap = liveMap(base);
  const targetMap = liveMap(target);

  const added: AnnotationDiff[] = [];
  const removed: AnnotationDiff[] = [];
  const modified: AnnotationDiff[] = [];

  for (const [id, t] of targetMap) {
    const b = baseMap.get(id);
    if (!b) {
      added.push({ id, kind: 'added', base: null, target: t, changes: [] });
    } else {
      const changes = fieldChanges(b, t);
      if (changes.length > 0) {
        modified.push({ id, kind: 'modified', base: b, target: t, changes });
      }
    }
  }
  for (const [id, b] of baseMap) {
    if (!targetMap.has(id)) {
      removed.push({ id, kind: 'removed', base: b, target: null, changes: [] });
    }
  }

  // Stable ordering by region start (micros) for readable display.
  const byStart = (x: AnnotationDiff, y: AnnotationDiff) => {
    const xs = x.target?.start ?? x.base?.start ?? '0';
    const ys = y.target?.start ?? y.base?.start ?? '0';
    return BigInt(xs) < BigInt(ys) ? -1 : BigInt(xs) > BigInt(ys) ? 1 : 0;
  };
  added.sort(byStart);
  removed.sort(byStart);
  modified.sort(byStart);

  return {
    added,
    removed,
    modified,
    identical: added.length === 0 && removed.length === 0 && modified.length === 0,
  };
}

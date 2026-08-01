import type { ReviewPackage } from './reviewPackage';
import type { LineageEntry, Project } from './model';
import { diffAnnotations, type VersionDiff } from './diff';
import { reduce } from './reducer';
import type { Operation } from './oplog';

/**
 * Lineage-aware merge analysis
 * -----------------------------------------------------------------------------
 * When a package arrives, we must decide whether it is:
 *   - a fresh project (no shared history) — plain import;
 *   - a descendant that already contains our history — fast-forward-ish merge;
 *   - a BRANCH built from an OLDER version — i.e. the sender diverged before
 *     some of our ops/approvals. For a branch we identify the common ancestor
 *     from the package genealogy, merge the incoming ops as a branch (append +
 *     dedup, conflicts surface), and report the difference against our current
 *     approved snapshot instead of overwriting the current project.
 *
 * The common ancestor is found purely from lineage metadata (package ids +
 * op frontiers), never by trusting the incoming project wholesale.
 */

export type MergeClassification =
  | 'fresh' // we have no project / no shared ops
  | 'up-to-date' // package adds nothing we don't already have
  | 'fast-forward' // package strictly extends our history
  | 'branch'; // package diverged from an older common ancestor

export interface MergeAnalysis {
  classification: MergeClassification;
  /** The common-ancestor package id, if one was found in the genealogy. */
  commonAncestorPackageId: string | null;
  /** Ops in the package not already in our local log (by opId). */
  incomingNewOpIds: string[];
  /** Local ops not present in the package (our divergence since the ancestor). */
  localOnlyOpIds: string[];
  /** True when the package was built before one of our approvals. */
  behindApproval: boolean;
  /** Ids of our approvals the sender had NOT seen (candidates to diff against). */
  approvalsSenderMissing: string[];
}

/**
 * Classify an incoming package against the local project + its log.
 */
export function analyzeMerge(
  localProject: Project | null,
  localOps: readonly Operation[],
  pkg: ReviewPackage,
): MergeAnalysis {
  const localOpIds = new Set(localOps.map((o) => o.opId));
  const pkgOpIds = new Set(pkg.ops.map((o) => o.opId));

  const incomingNewOpIds = pkg.ops.filter((o) => !localOpIds.has(o.opId)).map((o) => o.opId);
  const localOnlyOpIds = [...localOpIds].filter((id) => !pkgOpIds.has(id));

  // No local project at all -> fresh.
  if (!localProject || localOps.length === 0) {
    return {
      classification: 'fresh',
      commonAncestorPackageId: findCommonAncestor(localProject, pkg),
      incomingNewOpIds,
      localOnlyOpIds,
      behindApproval: false,
      approvalsSenderMissing: [],
    };
  }

  const commonAncestorPackageId = findCommonAncestor(localProject, pkg);

  // Which of our approvals did the sender NOT know about? If the package's
  // lineage lists approvedIds, anything we have beyond that set is unseen.
  const senderApproved = new Set(pkg.lineage.approvedIds ?? []);
  const approvalsSenderMissing = localProject.approvals
    .filter((a) => !a.withdrawn && !senderApproved.has(a.id))
    .map((a) => a.id);

  let classification: MergeClassification;
  if (incomingNewOpIds.length === 0) {
    classification = 'up-to-date';
  } else if (localOnlyOpIds.length === 0) {
    // Package contains everything we have plus more -> linear extension.
    classification = 'fast-forward';
  } else {
    // Both sides have ops the other lacks -> genuine branch.
    classification = 'branch';
  }

  return {
    classification,
    commonAncestorPackageId,
    incomingNewOpIds,
    localOnlyOpIds,
    behindApproval: approvalsSenderMissing.length > 0 && localOnlyOpIds.length > 0,
    approvalsSenderMissing,
  };
}

/**
 * Find the most recent package id that appears in BOTH the local genealogy and
 * the incoming package's ancestry (its own id + parents). This is the common
 * ancestor of the branch.
 */
function findCommonAncestor(
  localProject: Project | null,
  pkg: ReviewPackage,
): string | null {
  if (!localProject) return null;
  const localIds = new Set<string>();
  for (const entry of localProject.lineage) {
    localIds.add(entry.packageId);
    for (const p of entry.parents) localIds.add(p);
  }
  // Candidate ancestry of the incoming package: itself + its parents.
  const candidates = [pkg.lineage.packageId, ...pkg.lineage.parents];
  // Prefer a parent match (the package's own id won't be in our lineage yet
  // unless we merged it before), walking newest-first.
  for (const c of candidates) {
    if (localIds.has(c)) return c;
  }
  return null;
}

/**
 * After a branch merge has been applied to the local log, compute the diff of
 * the merged result against the current approved (non-withdrawn) snapshot, so
 * the user can see exactly what the incoming branch changed relative to what
 * was approved — the approved content itself is never overwritten.
 */
export interface ApprovedDiffResult {
  approvalId: string | null;
  approvalLabel: string | null;
  diff: VersionDiff | null;
}

export function diffMergedAgainstApproved(mergedOps: readonly Operation[]): ApprovedDiffResult {
  const { project } = reduce(mergedOps);
  if (!project) return { approvalId: null, approvalLabel: null, diff: null };
  const approved = latestApproval(project);
  if (!approved) return { approvalId: null, approvalLabel: null, diff: null };
  return {
    approvalId: approved.id,
    approvalLabel: approved.label,
    diff: diffAnnotations(approved.annotations, project.annotations),
  };
}

/** The most recent non-withdrawn approval, or null. */
export function latestApproval(project: Project) {
  for (let i = project.approvals.length - 1; i >= 0; i -= 1) {
    if (!project.approvals[i].withdrawn) return project.approvals[i];
  }
  return null;
}

export type { LineageEntry };

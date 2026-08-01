import { describe, it, expect } from 'vitest';
import { MemoryAdapter } from '../src/storage/MemoryAdapter';
import { ProjectSession } from '../src/core/session';
import { NullChannel } from '../src/core/channel';
import { reduce } from '../src/core/reducer';
import { diffAnnotations } from '../src/core/diff';
import { buildPackage, type PackageProvenance } from '../src/core/reviewPackage';
import { PackageImporter, type ImportProgress } from '../src/core/importer';
import { analyzeMerge } from '../src/core/lineage';

/**
 * Approval snapshots, version comparison, and lineage-aware branch merge.
 * -----------------------------------------------------------------------------
 * Proves the freeze-for-traceability requirements:
 *   - approve() freezes an immutable snapshot; later edits form NEW revisions
 *     and never rewrite approved content;
 *   - withdraw keeps the frozen content for the audit trail;
 *   - the diff engine compares by stable id with exact integer-micros bounds;
 *   - a package built from an OLDER version is recognised via the package
 *     genealogy (common ancestor) and merged as a BRANCH — it does not
 *     overwrite the current project — and its difference vs the approved
 *     snapshot is reported.
 */

const PROV: PackageProvenance = {
  exportedBy: 'Crew A',
  exportedByOrigin: 'winA',
  exportedAt: 1_700_000_000_000,
  tool: 'test',
};

function collect(): (p: ImportProgress) => void {
  return () => {};
}

async function newSession(id = 'p1', origin = 'winA', author = 'Alice') {
  const storage = new MemoryAdapter();
  const s = new ProjectSession(id, origin, author, storage, new NullChannel());
  await s.load();
  await s.createProject('Approval project');
  return { storage, s };
}

describe('approval snapshots: freeze + immutability', () => {
  it('freezes the current state and keeps it immutable after later edits', async () => {
    const { s } = await newSession();
    const annId = await s.createAnnotation({
      start: '1000000',
      end: '2000000',
      status: 'open',
      tags: [],
      body: 'original',
    });
    const approvalId = await s.approve('v1', 'first cut');

    // The snapshot captured the approved content.
    const snap = s.project!.approvals.find((a) => a.id === approvalId)!;
    expect(snap.annotations[annId].body).toBe('original');
    expect(snap.annotations[annId].status).toBe('open');

    // A later edit forms a NEW revision on the live project…
    await s.updateAnnotation(annId, { body: 'revised', status: 'resolved' });
    expect(s.project!.annotations[annId].body).toBe('revised');
    expect(s.project!.annotations[annId].rev).toBe(2);

    // …but the approved snapshot is unchanged (approved content not rewritten).
    const snapAfter = s.project!.approvals.find((a) => a.id === approvalId)!;
    expect(snapAfter.annotations[annId].body).toBe('original');
    expect(snapAfter.annotations[annId].status).toBe('open');
  });

  it('deep-freezes snapshot content so it cannot be mutated', async () => {
    const { s } = await newSession();
    const annId = await s.createAnnotation({
      start: '0', end: '1', status: 'open', tags: ['a'], body: 'x',
    });
    const approvalId = await s.approve('v1', '');
    const snap = s.project!.approvals.find((a) => a.id === approvalId)!;
    expect(Object.isFrozen(snap.annotations)).toBe(true);
    expect(Object.isFrozen(snap.annotations[annId])).toBe(true);
    // Attempting to mutate a frozen leaf throws in strict mode.
    expect(() => {
      (snap.annotations[annId] as unknown as { body: string }).body = 'hacked';
    }).toThrow();
  });

  it('withdrawal keeps the frozen content for traceability', async () => {
    const { s } = await newSession();
    const annId = await s.createAnnotation({
      start: '0', end: '1', status: 'open', tags: [], body: 'keep me',
    });
    const approvalId = await s.approve('v1', 'note');
    await s.withdrawApproval(approvalId, 'superseded');
    const snap = s.project!.approvals.find((a) => a.id === approvalId)!;
    expect(snap.withdrawn).toBe(true);
    expect(snap.withdrawNote).toBe('superseded');
    // Frozen content still available for audit.
    expect(snap.annotations[annId].body).toBe('keep me');
  });

  it('survives reload: approvals rebuild from the log', async () => {
    const { storage, s } = await newSession();
    await s.createAnnotation({ start: '0', end: '1', status: 'open', tags: [], body: 'v' });
    const approvalId = await s.approve('v1', '');
    const s2 = new ProjectSession('p1', 'winB', 'Bob', storage, new NullChannel());
    await s2.load();
    expect(s2.project!.approvals.some((a) => a.id === approvalId)).toBe(true);
  });
});

describe('version comparison (diff) uses exact micros', () => {
  it('reports added / removed / modified with integer-micros bounds', async () => {
    const { s } = await newSession();
    const keep = await s.createAnnotation({
      start: '1000000', end: '2000000', status: 'open', tags: [], body: 'keep',
    });
    const toRemove = await s.createAnnotation({
      start: '3000000', end: '4000000', status: 'open', tags: [], body: 'remove',
    });
    const approvalId = await s.approve('v1', '');
    const snap = s.project!.approvals.find((a) => a.id === approvalId)!;

    // Modify one, delete one, add one.
    await s.updateAnnotation(keep, { end: '2500000', status: 'resolved' });
    await s.deleteAnnotation(toRemove);
    const added = await s.createAnnotation({
      start: '5000000', end: '6000000', status: 'open', tags: ['new'], body: 'added',
    });

    const diff = diffAnnotations(snap.annotations, s.project!.annotations);
    expect(diff.identical).toBe(false);
    expect(diff.added.map((d) => d.id)).toEqual([added]);
    expect(diff.removed.map((d) => d.id)).toEqual([toRemove]);
    expect(diff.modified.map((d) => d.id)).toEqual([keep]);

    // Modified change carries exact micros before/after.
    const mod = diff.modified[0];
    const endChange = mod.changes.find((c) => c.field === 'end')!;
    expect(endChange.before).toBe('2000000');
    expect(endChange.after).toBe('2500000');
    const statusChange = mod.changes.find((c) => c.field === 'status')!;
    expect(statusChange.after).toBe('resolved');
  });

  it('treats identical versions as no-diff', async () => {
    const { s } = await newSession();
    await s.createAnnotation({ start: '10', end: '20', status: 'open', tags: [], body: 'x' });
    const approvalId = await s.approve('v1', '');
    const snap = s.project!.approvals.find((a) => a.id === approvalId)!;
    const diff = diffAnnotations(snap.annotations, s.project!.annotations);
    expect(diff.identical).toBe(true);
  });
});

describe('lineage-aware branch merge', () => {
  /** Build a package from a session's current ops with a given lineage. As in
   *  the real store, the exporter records its own lineage marker first so the
   *  package id enters the local genealogy. */
  async function pkgFrom(
    s: ProjectSession,
    packageId: string,
    parents: string[],
    approvedIds: string[] = [],
  ) {
    await s.markLineage(packageId, parents, s.getOps().map((o) => o.opId), 'export');
    return buildPackage({
      project: { id: 'p1', name: 'Approval project', createdAt: 1 },
      media: null,
      ops: s.getOps(),
      provenance: PROV,
      lineage: { packageId, parents, approvedIds },
    });
  }

  it('detects the common ancestor of a branch built from an older version', async () => {
    // Crew A builds v1 (pkg-a), then keeps editing locally.
    const { storage: storageA, s: a } = await newSession();
    await a.createAnnotation({ start: '0', end: '1', status: 'open', tags: [], body: 'base' });
    const base = await pkgFrom(a, 'pkg-a', []);

    // Crew B imports pkg-a, edits, and exports pkg-b (parent = pkg-a).
    const storageB = new MemoryAdapter();
    await new PackageImporter(base, 'p1', storageB, collect()).run();
    const b = new ProjectSession('p1', 'winB', 'Bob', storageB, new NullChannel());
    await b.load();
    await b.createAnnotation({ start: '2', end: '3', status: 'open', tags: [], body: 'from B' });
    const pkgB = await pkgFrom(b, 'pkg-b', ['pkg-a']);

    // Crew A meanwhile moved on locally (so pkg-b is based on an OLDER version).
    await a.createAnnotation({ start: '4', end: '5', status: 'open', tags: [], body: 'A later' });

    const localLog = await storageA.readLog('p1');
    const { project: localProject } = reduce(localLog);
    const analysis = analyzeMerge(localProject, localLog, pkgB);
    expect(analysis.commonAncestorPackageId).toBe('pkg-a');
    expect(analysis.classification).toBe('branch');
    expect(analysis.incomingNewOpIds.length).toBeGreaterThan(0);
    expect(analysis.localOnlyOpIds.length).toBeGreaterThan(0);
  });

  it('merges an older-version package as a branch WITHOUT overwriting current', async () => {
    const { storage: storageA, s: a } = await newSession();
    const annId = await a.createAnnotation({
      start: '0', end: '1000000', status: 'open', tags: [], body: 'base',
    });
    const base = await pkgFrom(a, 'pkg-a', []);

    // Crew B branch from pkg-a and add an annotation.
    const storageB = new MemoryAdapter();
    await new PackageImporter(base, 'p1', storageB, collect()).run();
    const b = new ProjectSession('p1', 'winB', 'Bob', storageB, new NullChannel());
    await b.load();
    await b.createAnnotation({
      start: '2000000', end: '3000000', status: 'open', tags: [], body: 'B branch note',
    });
    const pkgB = await pkgFrom(b, 'pkg-b', ['pkg-a']);

    // Crew A changes the base annotation locally, then approves.
    await a.updateAnnotation(annId, { body: 'A local edit' });
    await a.approve('v1', 'approved on A');

    // Import Crew B's older-version package into A.
    const result = await new PackageImporter(pkgB, 'p1', storageA, collect()).run();
    expect(result.status).toBe('complete');
    expect(result.analysis?.classification).toBe('branch');

    // Current project is NOT overwritten: A's local edit survives, and B's new
    // annotation is merged in as a branch.
    const merged = reduce(await storageA.readLog('p1')).project!;
    expect(merged.annotations[annId].body).toBe('A local edit');
    const bodies = Object.values(merged.annotations).map((x) => x.body);
    expect(bodies).toContain('B branch note');

    // The merge reports its difference against the approved snapshot.
    expect(result.approvedDiff?.approvalLabel).toBe('v1');
    expect(result.approvedDiff?.diff).not.toBeNull();
    // B's branch note is an addition relative to what was approved.
    const addedBodies = result.approvedDiff!.diff!.added.map((d) => d.target!.body);
    expect(addedBodies).toContain('B branch note');
  });

  it('records a lineage.mark merge marker (idempotent) after import', async () => {
    const { s: a } = await newSession();
    await a.createAnnotation({ start: '0', end: '1', status: 'open', tags: [], body: 'x' });
    const base = await pkgFrom(a, 'pkg-a', []);

    const storageC = new MemoryAdapter();
    await new PackageImporter(base, 'p1', storageC, collect()).run();
    // Re-import the same package: still exactly one merge marker for pkg-a.
    await new PackageImporter(base, 'p1', storageC, collect()).run();
    const log = await storageC.readLog('p1');
    const markers = log.filter(
      (o) => o.kind === 'lineage.mark' && o.packageId === 'pkg-a',
    );
    expect(markers.length).toBe(1);
  });
});

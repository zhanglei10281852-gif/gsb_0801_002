import { describe, it, expect } from 'vitest';
import { MemoryAdapter } from '../src/storage/MemoryAdapter';
import { ProjectSession } from '../src/core/session';
import { NullChannel } from '../src/core/channel';
import { reduce } from '../src/core/reducer';
import {
  buildPackage,
  parseAndVerify,
  serializePackage,
  verify,
  PACKAGE_VERSION,
  type PackageProvenance,
} from '../src/core/reviewPackage';
import { PackageImporter, type ImportProgress } from '../src/core/importer';
import {
  deriveRedactedPackageContent,
  redactionAliasMap,
  REDACTED_ORIGIN,
} from '../src/core/redaction';
import { analyzeMerge } from '../src/core/lineage';

/**
 * Redacted external-collaboration package.
 * -----------------------------------------------------------------------------
 * Proves the round-4 requirements:
 *   - a redacted package derived from an approval snapshot exposes NO raw media
 *     and NO internal author names, but keeps stable annotation ids + the exact
 *     integer-microsecond bounds so external reviewers comment on the same
 *     timeline;
 *   - it is a normal verifiable + importable package (checksum, version);
 *   - external feedback built on it reconnects to the origin genealogy via the
 *     common ancestor and merges as a BRANCH — it never overwrites the current
 *     project and never rewrites the immutable approved snapshot;
 *   - deriving a redacted package only READS the approval (immutability holds).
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

async function sessionWithApproval() {
  const storage = new MemoryAdapter();
  const s = new ProjectSession('p1', 'winA', 'Alice', storage, new NullChannel());
  await s.load();
  await s.createProject('Redaction project');
  await s.attachMedia({
    name: 'secret-shot.mp4',
    mime: 'video/mp4',
    size: 987654321,
    lastModified: 42,
    kind: 'video',
  });
  const media = s.project!.media!;
  await s.setMediaDuration(media.id, '6000000');
  const a1 = await s.createAnnotation({
    start: '1500000',
    end: '2500000',
    status: 'open',
    tags: ['audio'],
    body: 'clipping at 1.5s',
  });
  // A second annotation authored by a different internal reviewer.
  const s2 = new ProjectSession('p1', 'winB', 'Bob', storage, new NullChannel());
  await s2.load();
  const a2 = await s2.createAnnotation({
    start: '4000000',
    end: '5000000',
    status: 'in-progress',
    tags: [],
    body: 'framing note',
  });
  await s.resync();
  const approvalId = await s.approve('v1 现场初审', 'ready for external review');
  return { storage, s, approvalId, a1, a2 };
}

/** Build a verifiable redacted package for a session's latest approval. */
function redactedPackageFor(s: ProjectSession, approvalId: string) {
  const proj = s.project!;
  const approval = proj.approvals.find((a) => a.id === approvalId)!;
  const baseSeq = s.getOps().reduce((m, o) => Math.max(m, o.seq), 0);
  const { ops, media, redaction } = deriveRedactedPackageContent(
    approval,
    proj.id,
    proj.name,
    baseSeq,
  );
  return buildPackage({
    project: { id: proj.id, name: proj.name, createdAt: proj.createdAt },
    media,
    ops,
    provenance: { ...PROV, exportedBy: '内部团队（脱敏）', exportedByOrigin: 'redacted' },
    lineage: { packageId: 'pkg-redacted-1', parents: ['pkg-a'], approvedIds: [approvalId] },
    redaction,
  });
}

describe('redacted package: derivation hides media + authors', () => {
  it('strips media identity but keeps duration, and aliases every author', async () => {
    const { s, approvalId } = await sessionWithApproval();
    const pkg = redactedPackageFor(s, approvalId);

    // Media: no real name, no content hash, size zeroed — but duration kept so
    // the external timeline still lines up.
    expect(pkg.media).not.toBeNull();
    expect(pkg.media!.name).not.toContain('secret-shot');
    expect(pkg.media!.contentHash).toBeNull();
    expect(pkg.media!.size).toBe(0);
    expect(pkg.media!.durationMicros).toBe('6000000');

    // No op carries a real internal author name; all authored under aliases or
    // the team label, and stamped with the redacted origin.
    const authors = new Set(pkg.ops.map((o) => o.author));
    expect(authors.has('Alice')).toBe(false);
    expect(authors.has('Bob')).toBe(false);
    for (const op of pkg.ops) {
      expect(op.origin).toBe(REDACTED_ORIGIN);
    }
    // Two distinct internal reviewers -> two distinct aliases survive.
    const annOps = pkg.ops.filter((o) => o.kind === 'annotation.create');
    const annAuthors = new Set(annOps.map((o) => o.author));
    expect(annAuthors.size).toBe(2);
    for (const a of annAuthors) expect(a).toMatch(/^复核员/);
  });

  it('preserves stable annotation ids and exact integer-micros bounds', async () => {
    const { s, approvalId, a1, a2 } = await sessionWithApproval();
    const pkg = redactedPackageFor(s, approvalId);
    const created = pkg.ops.filter((o) => o.kind === 'annotation.create') as Array<
      Extract<import('../src/core/oplog').Operation, { kind: 'annotation.create' }>
    >;
    const byId = new Map(created.map((o) => [o.annotationId, o]));
    // Stable ids carried verbatim.
    expect(byId.has(a1)).toBe(true);
    expect(byId.has(a2)).toBe(true);
    // Exact micros bounds preserved (decimal-string integers, no float drift).
    expect(byId.get(a1)!.start).toBe('1500000');
    expect(byId.get(a1)!.end).toBe('2500000');
    expect(byId.get(a2)!.start).toBe('4000000');
  });

  it('is a verifiable, current-version package carrying redaction provenance', async () => {
    const { s, approvalId } = await sessionWithApproval();
    const pkg = redactedPackageFor(s, approvalId);
    const raw = serializePackage(pkg);
    const { pkg: parsed, verification } = parseAndVerify(raw);
    expect(verification.ok).toBe(true);
    expect(parsed!.version).toBe(PACKAGE_VERSION);
    expect(parsed!.redaction?.redacted).toBe(true);
    expect(parsed!.redaction?.fromApprovalId).toBe(approvalId);
    // Tampering is still detected.
    const tampered = { ...pkg, project: { ...pkg.project, name: 'leak' } };
    expect(verify(tampered).ok).toBe(false);
  });

  it('alias map is deterministic (stable checksum across re-derivation)', async () => {
    const { s, approvalId } = await sessionWithApproval();
    const proj = s.project!;
    const approval = proj.approvals.find((a) => a.id === approvalId)!;
    const m1 = redactionAliasMap(approval.annotations);
    const m2 = redactionAliasMap(approval.annotations);
    expect([...m1.entries()]).toEqual([...m2.entries()]);
  });

  it('deriving a redacted package does not mutate the approved snapshot', async () => {
    const { s, approvalId, a1 } = await sessionWithApproval();
    const approval = s.project!.approvals.find((a) => a.id === approvalId)!;
    redactedPackageFor(s, approvalId);
    // The frozen snapshot is still frozen and unchanged.
    expect(Object.isFrozen(approval.annotations)).toBe(true);
    expect(approval.annotations[a1].author).toBe('Alice');
    expect(approval.annotations[a1].body).toBe('clipping at 1.5s');
  });
});

describe('redacted package: external feedback reconnects as a branch', () => {
  it('external comments merge back WITHOUT overwriting current or approved content', async () => {
    const { storage: storageA, s: a, approvalId, a1 } = await sessionWithApproval();

    // Internal work continues on the origin after the redacted export.
    await a.updateAnnotation(a1, { body: 'internal refinement after export' });

    // Produce the redacted package the origin would hand out, recording its
    // lineage on the origin project so the return trip finds a common ancestor.
    const proj = a.project!;
    const approval = proj.approvals.find((x) => x.id === approvalId)!;
    const baseSeq = a.getOps().reduce((m, o) => Math.max(m, o.seq), 0);
    const derived = deriveRedactedPackageContent(approval, proj.id, proj.name, baseSeq);
    const packageId = 'pkg-redacted-1';
    const parents = proj.lineage.map((l) => l.packageId);
    await a.markLineage(packageId, parents, derived.ops.map((o) => o.opId), 'export');
    const redactedPkg = buildPackage({
      project: { id: proj.id, name: proj.name, createdAt: proj.createdAt },
      media: derived.media,
      ops: derived.ops,
      provenance: { ...PROV, exportedBy: '内部团队（脱敏）' },
      lineage: { packageId, parents, approvedIds: [approvalId] },
      redaction: derived.redaction,
    });

    // External party imports it into a FRESH store, adds a comment, exports back.
    const storageExt = new MemoryAdapter();
    await new PackageImporter(redactedPkg, 'p1', storageExt, collect()).run();
    const ext = new ProjectSession('p1', 'winEXT', '外部评审', storageExt, new NullChannel());
    await ext.load();
    // External reviewer must see the same timeline: the approved annotation id.
    expect(ext.project!.annotations[a1]).toBeDefined();
    expect(ext.project!.annotations[a1].start).toBe('1500000');
    const extNote = await ext.createAnnotation({
      start: '1800000',
      end: '2200000',
      status: 'open',
      tags: ['external'],
      body: 'external: please double-check this cut',
    });
    await ext.markLineage('pkg-ext-1', [packageId], ext.getOps().map((o) => o.opId), 'export');
    const feedbackPkg = buildPackage({
      project: { id: 'p1', name: proj.name, createdAt: proj.createdAt },
      media: derived.media,
      ops: ext.getOps(),
      provenance: { ...PROV, exportedBy: '外部评审', exportedByOrigin: 'winEXT' },
      lineage: { packageId: 'pkg-ext-1', parents: [packageId], approvedIds: [] },
    });

    // The feedback is built on an OLDER version (the redacted snapshot), so it is
    // recognised as a branch and merged without clobbering the origin.
    const localLog = await storageA.readLog('p1');
    const analysis = analyzeMerge(reduce(localLog).project, localLog, feedbackPkg);
    expect(analysis.commonAncestorPackageId).toBe(packageId);
    expect(analysis.classification).toBe('branch');

    const result = await new PackageImporter(
      feedbackPkg,
      'p1',
      storageA,
      collect(),
      undefined,
      { origin: 'winA', author: 'Alice' },
    ).run();
    expect(result.status).toBe('complete');
    expect(result.analysis?.classification).toBe('branch');

    const merged = reduce(await storageA.readLog('p1')).project!;
    // Origin's internal refinement survived (not overwritten by the redacted
    // baseline op, which is a no-op because the id already exists).
    expect(merged.annotations[a1].body).toBe('internal refinement after export');
    // External comment is merged in as a new annotation.
    const bodies = Object.values(merged.annotations).map((x) => x.body);
    expect(bodies).toContain('external: please double-check this cut');
    // The approved snapshot remains immutable through the whole round trip.
    const stillApproved = merged.approvals.find((x) => x.id === approvalId)!;
    expect(stillApproved.annotations[a1].body).toBe('clipping at 1.5s');
    // The external addition shows up as a diff against the approved snapshot.
    const addedBodies = result.approvedDiff!.diff!.added.map((d) => d.target!.body);
    expect(addedBodies).toContain('external: please double-check this cut');
    // And it targets the same timeline region the external party saw.
    expect(merged.annotations[extNote].start).toBe('1800000');
  });
});

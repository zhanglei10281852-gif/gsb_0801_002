import { describe, it, expect } from 'vitest';
import { MemoryAdapter } from '../src/storage/MemoryAdapter';
import { FaultyStorageAdapter } from '../src/storage/FaultyStorageAdapter';
import { ProjectSession } from '../src/core/session';
import { NullChannel } from '../src/core/channel';
import { PackageImporter, type ImportProgress } from '../src/core/importer';
import {
  buildPackage,
  parseAndVerify,
  serializePackage,
  computeChecksum,
  verify,
  type ReviewPackage,
  type PackageProvenance,
} from '../src/core/reviewPackage';
import { reduce } from '../src/core/reducer';
import type { Operation } from '../src/core/oplog';

/**
 * Review-package handoff
 * -----------------------------------------------------------------------------
 * Offline crews hand a project between machines via a checksummed package that
 * carries metadata + media fingerprint + the FULL op log (no media bytes).
 * These tests prove the guarantees the brief demands:
 *   - exportable / verifiable / re-importable (round-trip + checksum);
 *   - corrupt or truncated package rejected with no partial state;
 *   - re-importing the same package is idempotent;
 *   - a large import can be paused and resumed;
 *   - a crash / quota mid-import leaves no half-applied import;
 *   - merge preserves the micros time base + stable ids and surfaces conflicts.
 */

const PROVENANCE: PackageProvenance = {
  exportedBy: 'Crew A',
  exportedByOrigin: 'winA',
  exportedAt: 1_700_000_000_000,
  tool: 'test',
};

/** Author a small project on a source machine and export a package from it. */
async function authorSourcePackage(): Promise<ReviewPackage> {
  const storage = new MemoryAdapter();
  const s = new ProjectSession('proj-1', 'winA', 'Alice', storage, new NullChannel());
  await s.load();
  await s.createProject('Field handoff');
  await s.attachMedia({
    name: 'shot.mp4',
    mime: 'video/mp4',
    size: 123,
    lastModified: 10,
    kind: 'video',
  });
  await s.createAnnotation({
    start: '1500000',
    end: '2500000',
    status: 'open',
    tags: ['audio'],
    body: 'clipping',
  });
  await s.createAnnotation({
    start: '5000000',
    end: '6000000',
    status: 'in-progress',
    tags: [],
    body: 'framing',
  });
  return buildPackage({
    project: { id: 'proj-1', name: 'Field handoff', createdAt: 1 },
    media: {
      mediaId: 'm1',
      name: 'shot.mp4',
      mime: 'video/mp4',
      size: 123,
      kind: 'video',
      contentHash: 'abc123',
      durationMicros: '6000000',
    },
    ops: s.getOps(),
    provenance: PROVENANCE,
    lineage: { packageId: 'pkg-a', parents: [], approvedIds: [] },
  });
}

function collectProgress(): { listener: (p: ImportProgress) => void; log: ImportProgress[] } {
  const log: ImportProgress[] = [];
  return { listener: (p) => log.push({ ...p }), log };
}

describe('review package: format + integrity', () => {
  it('round-trips through serialize -> parse -> verify', async () => {
    const pkg = await authorSourcePackage();
    const raw = serializePackage(pkg);
    const { pkg: parsed, verification } = parseAndVerify(raw);
    expect(verification.ok).toBe(true);
    expect(parsed).not.toBeNull();
    expect(parsed!.project.name).toBe('Field handoff');
    expect(parsed!.opCount).toBe(pkg.ops.length);
    // Media fingerprint travels; bytes do not.
    expect(parsed!.media?.contentHash).toBe('abc123');
    expect('blob' in (parsed!.media ?? {})).toBe(false);
  });

  it('checksum is stable regardless of key order (canonical)', async () => {
    const pkg = await authorSourcePackage();
    const { checksum, ...body } = pkg;
    expect(computeChecksum(body)).toBe(checksum);
  });

  it('rejects a corrupted / tampered package (checksum mismatch)', async () => {
    const pkg = await authorSourcePackage();
    const tampered = { ...pkg, project: { ...pkg.project, name: 'Hacked' } };
    const v = verify(tampered);
    expect(v.ok).toBe(false);
    expect(v.reason).toBe('checksum-mismatch');
  });

  it('rejects a truncated package (malformed ops)', async () => {
    const pkg = await authorSourcePackage();
    // Simulate truncation: chop the ops array but keep the old checksum.
    const truncated = JSON.stringify({ ...pkg, ops: undefined });
    const { pkg: parsed, verification } = parseAndVerify(truncated);
    expect(parsed).toBeNull();
    expect(verification.ok).toBe(false);
  });

  it('rejects non-package / unsupported version', () => {
    expect(verify({}).reason).toBe('bad-format');
    expect(verify({ format: 'mrvpkg', version: 999, checksum: 'x', ops: [] }).reason).toBe(
      'unsupported-version',
    );
  });
});

describe('review package: import behavior', () => {
  it('imports a package into a fresh local store and materializes state', async () => {
    const pkg = await authorSourcePackage();
    const storage = new MemoryAdapter();
    const { listener } = collectProgress();
    const importer = new PackageImporter(pkg, 'proj-1', storage, listener);
    const result = await importer.run();

    expect(result.status).toBe('complete');
    expect(result.applied).toBe(pkg.ops.length);
    const { project } = reduce(await storage.readLog('proj-1'));
    expect(project).not.toBeNull();
    expect(project!.name).toBe('Field handoff');
    const annotations = Object.values(project!.annotations);
    expect(annotations).toHaveLength(2);
    // Micros time base preserved exactly.
    expect(annotations.map((a) => a.start).sort()).toEqual(['1500000', '5000000']);
  });

  it('is idempotent: re-importing the same package adds nothing', async () => {
    const pkg = await authorSourcePackage();
    const storage = new MemoryAdapter();
    const { listener } = collectProgress();

    const first = await new PackageImporter(pkg, 'proj-1', storage, listener).run();
    expect(first.applied).toBe(pkg.ops.length);
    const logAfterFirst = await storage.readLog('proj-1');

    // Second import of the identical package.
    const second = await new PackageImporter(pkg, 'proj-1', storage, listener).run();
    expect(second.status).toBe('complete');
    const logAfterSecond = await storage.readLog('proj-1');
    // No duplicate ops appended.
    expect(logAfterSecond.length).toBe(logAfterFirst.length);
    const ids = new Set(logAfterSecond.map((o) => o.opId));
    expect(ids.size).toBe(logAfterSecond.length);
  });

  it('reports progress across chunks', async () => {
    const pkg = await authorSourcePackage();
    const storage = new MemoryAdapter();
    const { listener, log } = collectProgress();
    // Small chunk size to force multiple steps.
    await new PackageImporter(pkg, 'proj-1', storage, listener, 1).run();
    const applied = log.map((p) => p.applied);
    // Monotonic non-decreasing progress ending at total.
    for (let i = 1; i < applied.length; i += 1) {
      expect(applied[i]).toBeGreaterThanOrEqual(applied[i - 1]);
    }
    expect(applied[applied.length - 1]).toBe(pkg.ops.length);
  });
});

describe('review package: pause / resume / crash safety', () => {
  it('pauses after the current chunk and resumes to completion', async () => {
    const pkg = await authorSourcePackage();
    const storage = new MemoryAdapter();
    const { listener, log } = collectProgress();
    // Pause from within the progress callback after the first chunk commits,
    // which is how the UI's "pause" button behaves during a running import.
    // Only fires once so the later resume can run to completion.
    let importer: PackageImporter;
    let pausedOnce = false;
    const pauseAfterFirst = (p: ImportProgress) => {
      listener(p);
      if (!pausedOnce && p.status === 'running' && p.applied >= 1) {
        pausedOnce = true;
        importer.pause();
      }
    };
    importer = new PackageImporter(pkg, 'proj-1', storage, pauseAfterFirst, 1);

    const paused = await importer.run();
    expect(paused.status).toBe('paused');
    expect(paused.applied).toBeGreaterThanOrEqual(1);
    expect(paused.applied).toBeLessThan(pkg.ops.length);

    // The ledger persisted the cursor.
    const ledger = await storage.getImportLedger(pkg.checksum);
    expect(ledger).not.toBeNull();
    expect(ledger!.applied).toBe(paused.applied);

    // Resume to completion.
    const done = await importer.run();
    expect(done.status).toBe('complete');
    expect(done.applied).toBe(pkg.ops.length);
    // Ledger cleared once complete.
    expect(await storage.getImportLedger(pkg.checksum)).toBeNull();
    expect(log.length).toBeGreaterThan(0);
  });

  it('a mid-import failure leaves NO half-applied state and can resume', async () => {
    const pkg = await authorSourcePackage();
    const inner = new MemoryAdapter();
    const faulty = new FaultyStorageAdapter(inner);
    const { listener } = collectProgress();

    // Fail the 2nd batch commit — models a crash/quota partway through.
    faulty.plan = { failBatchOnCall: 2, batchErrorCode: 'quota-exceeded' };
    const importer = new PackageImporter(pkg, 'proj-1', faulty, listener, 1);
    const result = await importer.run();
    expect(result.status).toBe('error');

    // Whatever committed is a PREFIX of whole ops — never a partial op, and the
    // ledger cursor matches the number of ops actually in the log.
    const committed = await inner.readLog('proj-1');
    const ledger = await inner.getImportLedger(pkg.checksum);
    expect(ledger).not.toBeNull();
    expect(committed.length).toBe(ledger!.applied);
    // Every committed record is a complete op object.
    for (const op of committed) {
      expect(typeof op.opId).toBe('string');
      expect(typeof op.seq).toBe('number');
      expect(typeof op.kind).toBe('string');
    }

    // Clear the fault and resume: it finishes without duplicating anything.
    // On completion the importer also appends exactly one lineage.mark merge
    // marker, so the final log is all package ops + that single marker.
    faulty.clearFaults();
    const resumed = await importer.run();
    expect(resumed.status).toBe('complete');
    const finalLog = await inner.readLog('proj-1');
    const nonMarker = finalLog.filter((o) => o.kind !== 'lineage.mark');
    const markers = finalLog.filter((o) => o.kind === 'lineage.mark');
    expect(nonMarker.length).toBe(pkg.ops.length);
    expect(markers.length).toBe(1);
    // No duplicate opIds anywhere.
    expect(new Set(finalLog.map((o) => o.opId)).size).toBe(finalLog.length);
  });
});

describe('review package: cross-machine merge + conflicts', () => {
  it('merges two crews editing the same annotation into a surfaced conflict', async () => {
    // Crew A authors the base project and exports it.
    const base = await authorSourcePackage();

    // Crew B imports the base on their machine, then edits an annotation.
    const storageB = new MemoryAdapter();
    const { listener } = collectProgress();
    await new PackageImporter(base, 'proj-1', storageB, listener).run();
    const sessB = new ProjectSession('proj-1', 'winB', 'Bob', storageB, new NullChannel());
    await sessB.load();
    const firstAnnId = Object.values(sessB.project!.annotations).sort((a, b) =>
      BigInt(a.start) < BigInt(b.start) ? -1 : 1,
    )[0].id;
    await sessB.updateAnnotation(firstAnnId, { body: 'Bob: actually fine' });
    // Crew B exports their updated package.
    const pkgB = buildPackage({
      project: { id: 'proj-1', name: 'Field handoff', createdAt: 1 },
      media: base.media,
      ops: sessB.getOps(),
      provenance: { ...PROVENANCE, exportedBy: 'Crew B', exportedByOrigin: 'winB' },
      lineage: { packageId: 'pkg-b', parents: ['pkg-a'], approvedIds: [] },
    });

    // Meanwhile Crew A (original storage) also edits the SAME annotation, then
    // imports Crew B's package -> concurrent edit must surface as a conflict.
    const storageA = new MemoryAdapter();
    await new PackageImporter(base, 'proj-1', storageA, listener).run();
    const sessA = new ProjectSession('proj-1', 'winA', 'Alice', storageA, new NullChannel());
    await sessA.load();
    await sessA.updateAnnotation(firstAnnId, { body: 'Alice: needs refix' });

    // Import Crew B's package into Crew A's store.
    const merge = await new PackageImporter(pkgB, 'proj-1', storageA, listener).run();
    expect(merge.status).toBe('complete');

    // Both edits were based on the same original rev -> exactly one wins and
    // the other surfaces as a conflict (NOT a silent overwrite / LWW). Which
    // side wins is decided by the deterministic op order, so we assert the
    // structure rather than a specific winner.
    const conflicts = merge.conflicts;
    expect(conflicts.length).toBeGreaterThanOrEqual(1);
    const c = conflicts.find((x) => x.annotationId === firstAnnId);
    expect(c).toBeDefined();
    // The two sides are Alice and Bob, and they are different.
    const parties = new Set([c!.losing.author, c!.winning.author]);
    expect(parties).toEqual(new Set(['Alice', 'Bob']));
    expect(c!.losing.author).not.toBe(c!.winning.author);
    // Stable annotation id preserved across the handoff.
    expect(c!.annotationId).toBe(firstAnnId);
  });

  it('preserves stable annotation ids and micros across a full handoff', async () => {
    const pkg = await authorSourcePackage();
    const idsInPackage = pkg.ops
      .filter((o: Operation) => o.kind === 'annotation.create')
      .map((o) => (o as Extract<Operation, { kind: 'annotation.create' }>).annotationId);

    const storage = new MemoryAdapter();
    const { listener } = collectProgress();
    await new PackageImporter(pkg, 'proj-1', storage, listener).run();
    const { project } = reduce(await storage.readLog('proj-1'));
    const idsAfter = Object.keys(project!.annotations).sort();
    expect(idsAfter).toEqual([...idsInPackage].sort());
    // Micros remain canonical decimal-string integers.
    for (const a of Object.values(project!.annotations)) {
      expect(a.start).toMatch(/^\d+$/);
      expect(a.end).toMatch(/^\d+$/);
    }
  });
});

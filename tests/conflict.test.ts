import { describe, it, expect, beforeEach } from 'vitest';
import { ProjectSession } from '../src/core/session';
import { BroadcastChannelBus, NullChannel } from '../src/core/channel';
import { MemoryAdapter } from '../src/storage/MemoryAdapter';

/**
 * Two-window concurrency
 * -----------------------------------------------------------------------------
 * The field failure mode is "the same project is open in two windows and both
 * keep editing". Requirements exercised here:
 *   - concurrent edits to the SAME annotation must NOT silently overwrite and
 *     must NOT be resolved by naive last-writer-wins;
 *   - instead the losing edit surfaces as a Conflict that names both sides;
 *   - the user can resolve it, and the resolution is itself durable.
 *   - concurrent edits to DIFFERENT annotations both survive (no false conflict).
 */

async function resetDb(): Promise<void> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('media-review-station');
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
}

describe('two-window conflicts', () => {
  beforeEach(resetDb);

  it('surfaces a conflict instead of last-writer-wins on the same annotation', async () => {
    // Two windows share ONE durable store (the real cross-window situation) and
    // a shared channel bus so peer notifications propagate.
    const storage = new MemoryAdapter();
    const bus = new BroadcastChannelBus('test-conflict');

    const winA = new ProjectSession('p1', 'winA', 'Alice', storage, bus);
    await winA.load();
    await winA.createProject('Shared project');
    const annId = await winA.createAnnotation({
      start: '1000000',
      end: '2000000',
      status: 'open',
      tags: [],
      body: 'original',
    });

    const winB = new ProjectSession('p1', 'winB', 'Bob', storage, bus);
    await winB.load();
    // Both windows now see rev 1 of the annotation.
    expect(winA.project!.annotations[annId].rev).toBe(1);
    expect(winB.project!.annotations[annId].rev).toBe(1);

    // Alice edits first and commits -> rev 2.
    await winA.updateAnnotation(annId, { body: 'Alice says clipping' });
    expect(winA.project!.annotations[annId].rev).toBe(2);

    // Bob edits based on the STALE rev 1 (he began before syncing).
    await winB.updateAnnotation(annId, { body: 'Bob says framing' });

    // Bob's session must NOT have silently overwritten Alice's content.
    await winB.resync();
    const conflicts = winB.conflicts;
    expect(conflicts.length).toBe(1);
    const c = conflicts[0];
    expect(c.annotationId).toBe(annId);
    expect(c.baseRev).toBe(1);
    expect(c.currentRev).toBe(2);
    // Provenance is legible: losing side is Bob, winning side is Alice.
    expect(c.losing.author).toBe('Bob');
    expect(c.winning.author).toBe('Alice');
    expect(c.attempted?.body).toBe('Bob says framing');

    // The materialized annotation still holds Alice's committed value (no
    // silent overwrite by Bob's losing op).
    expect(winB.project!.annotations[annId].body).toBe('Alice says clipping');

    bus.close();
  });

  it('lets the user resolve a conflict by applying the losing intent', async () => {
    const storage = new MemoryAdapter();
    const bus = new NullChannel();

    const winA = new ProjectSession('p1', 'winA', 'Alice', storage, bus);
    await winA.load();
    await winA.createProject('P');
    const annId = await winA.createAnnotation({
      start: '0',
      end: '1000000',
      status: 'open',
      tags: [],
      body: 'orig',
    });

    const winB = new ProjectSession('p1', 'winB', 'Bob', storage, bus);
    await winB.load();

    await winA.updateAnnotation(annId, { status: 'resolved' });
    await winB.updateAnnotation(annId, { status: 'wont-fix' });
    await winB.resync();
    expect(winB.conflicts).toHaveLength(1);

    const c = winB.conflicts[0];
    // Bob decides his classification wins after reviewing: apply his patch on
    // top of the current revision.
    await winB.resolveConflict(c, 'apply', { status: 'wont-fix' });
    expect(winB.conflicts).toHaveLength(0);
    expect(winB.project!.annotations[annId].status).toBe('wont-fix');

    // The resolution is durable: a fresh reload reflects it and has no conflict.
    const winC = new ProjectSession('p1', 'winC', 'Carol', storage, bus);
    await winC.load();
    expect(winC.conflicts).toHaveLength(0);
    expect(winC.project!.annotations[annId].status).toBe('wont-fix');
  });

  it('keeps concurrent edits to different annotations without false conflicts', async () => {
    const storage = new MemoryAdapter();
    const bus = new NullChannel();

    const winA = new ProjectSession('p1', 'winA', 'Alice', storage, bus);
    await winA.load();
    await winA.createProject('P');
    const a = await winA.createAnnotation({
      start: '0', end: '1', status: 'open', tags: [], body: 'A',
    });
    const winB = new ProjectSession('p1', 'winB', 'Bob', storage, bus);
    await winB.load();
    const b = await winB.createAnnotation({
      start: '2', end: '3', status: 'open', tags: [], body: 'B',
    });

    await winA.updateAnnotation(a, { body: 'A2' });
    await winB.updateAnnotation(b, { body: 'B2' });

    await winA.resync();
    await winB.resync();
    expect(winA.conflicts).toHaveLength(0);
    expect(winB.conflicts).toHaveLength(0);
    expect(winA.project!.annotations[a].body).toBe('A2');
    expect(winA.project!.annotations[b].body).toBe('B2');
  });

  it('produces identical reduced state in both windows regardless of merge order', async () => {
    const storage = new MemoryAdapter();
    const bus = new NullChannel();
    const winA = new ProjectSession('p1', 'winA', 'Alice', storage, bus);
    await winA.load();
    await winA.createProject('P');
    const winB = new ProjectSession('p1', 'winB', 'Bob', storage, bus);
    await winB.load();

    await winA.createAnnotation({ start: '0', end: '1', status: 'open', tags: [], body: 'a' });
    await winB.createAnnotation({ start: '2', end: '3', status: 'open', tags: [], body: 'b' });
    await winA.resync();
    await winB.resync();

    expect(JSON.stringify(winA.project)).toBe(JSON.stringify(winB.project));
  });
});

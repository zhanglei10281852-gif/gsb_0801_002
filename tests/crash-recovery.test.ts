import { describe, it, expect, beforeEach } from 'vitest';
import { IndexedDbAdapter } from '../src/storage/IndexedDbAdapter';
import { FaultyStorageAdapter } from '../src/storage/FaultyStorageAdapter';
import { StorageError } from '../src/storage/StorageAdapter';
import { ProjectSession } from '../src/core/session';
import { NullChannel } from '../src/core/channel';
import { reduce } from '../src/core/reducer';

/**
 * Crash recovery
 * -----------------------------------------------------------------------------
 * The field failure mode is "the OS kills the browser". We must guarantee that
 * on reopen there is never "half an annotation": either a create op fully
 * committed (annotation present) or it did not (annotation absent). Because one
 * annotation edit == one atomic op append, a torn write can only lose the whole
 * op, never part of it.
 */
async function freshDb(): Promise<IndexedDbAdapter> {
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase('media-review-station');
    req.onsuccess = () => resolve();
    req.onerror = () => resolve();
    req.onblocked = () => resolve();
  });
  const a = new IndexedDbAdapter();
  await a.init();
  return a;
}

describe('crash recovery via op log', () => {
  beforeEach(async () => {
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('media-review-station');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });

  it('recovers fully-committed annotations after a simulated crash', async () => {
    const storage = await freshDb();
    const s1 = new ProjectSession('p1', 'winA', 'Alice', storage, new NullChannel());
    await s1.load();
    await s1.createProject('Field review');
    const a1 = await s1.createAnnotation({
      start: '1000000',
      end: '2000000',
      status: 'open',
      tags: ['audio'],
      body: 'clipping at 1s',
    });
    const a2 = await s1.createAnnotation({
      start: '3000000',
      end: '4000000',
      status: 'in-progress',
      tags: [],
      body: 'check framing',
    });
    // Simulate a hard crash: drop the in-memory session entirely (no close).
    storage.close();

    // Reopen: a brand new session must rebuild identical state from the log.
    const storage2 = new IndexedDbAdapter();
    await storage2.init();
    const s2 = new ProjectSession('p1', 'winB', 'Alice', storage2, new NullChannel());
    const state = await s2.load();
    expect(state.project).not.toBeNull();
    expect(Object.keys(state.project!.annotations).sort()).toEqual([a1, a2].sort());
    expect(state.project!.annotations[a1].body).toBe('clipping at 1s');
    expect(state.project!.annotations[a1].rev).toBe(1);
    storage2.close();
  });

  it('never persists a half annotation when the append tears', async () => {
    const inner = await freshDb();
    const faulty = new FaultyStorageAdapter(inner);
    const s1 = new ProjectSession('p1', 'winA', 'Alice', faulty, new NullChannel());
    await s1.load();
    await s1.createProject('Field review');
    await s1.createAnnotation({
      start: '0',
      end: '1000000',
      status: 'open',
      tags: [],
      body: 'good one',
    });

    // The NEXT append fails hard (quota) — mimicking a crash/quota during write.
    faulty.plan = { failAllAppends: true, appendErrorCode: 'quota-exceeded' };
    await expect(
      s1.createAnnotation({
        start: '2000000',
        end: '3000000',
        status: 'open',
        tags: [],
        body: 'this must not survive',
      }),
    ).rejects.toBeInstanceOf(StorageError);

    // Recover from the durable log directly: only the committed op is present.
    faulty.clearFaults();
    const log = await inner.readLog('p1');
    const { project } = reduce(log);
    const bodies = Object.values(project!.annotations).map((a) => a.body);
    expect(bodies).toContain('good one');
    expect(bodies).not.toContain('this must not survive');
    // Exactly one annotation exists — no phantom, no partial record.
    expect(Object.keys(project!.annotations)).toHaveLength(1);
    inner.close();
  });

  it('does not resurrect or reuse a deleted annotation id', async () => {
    const storage = await freshDb();
    const s1 = new ProjectSession('p1', 'winA', 'Alice', storage, new NullChannel());
    await s1.load();
    await s1.createProject('P');
    const id = await s1.createAnnotation({
      start: '0',
      end: '1',
      status: 'open',
      tags: [],
      body: 'first',
    });
    await s1.deleteAnnotation(id);
    const id2 = await s1.createAnnotation({
      start: '0',
      end: '1',
      status: 'open',
      tags: [],
      body: 'second',
    });
    expect(id2).not.toBe(id);

    // After reload the allocator must still not mint the old id.
    storage.close();
    const storage2 = new IndexedDbAdapter();
    await storage2.init();
    const s2 = new ProjectSession('p1', 'winA', 'Alice', storage2, new NullChannel());
    await s2.load();
    const id3 = await s2.createAnnotation({
      start: '0',
      end: '1',
      status: 'open',
      tags: [],
      body: 'third',
    });
    expect(id3).not.toBe(id);
    expect(id3).not.toBe(id2);
    storage2.close();
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../storage/memory';
import { QuotaExceededStorageError } from '../storage/errors';
import { ProjectStore } from '../store/projectStore';
import type { ProjectEvent } from '../types';

function makeFile(name: string, type: string): File {
  const blob = new Blob(['mock-media-content'], { type });
  return new File([blob], name, { type });
}

async function seedProject(): Promise<{ adapter: MemoryStorageAdapter; projectId: string }> {
  const adapter = new MemoryStorageAdapter();
  const store = new ProjectStore(adapter);
  store._shutdownChannel();
  await store.init();
  const projectId = await store.createProject({
    name: '崩溃恢复测试',
    mediaKind: 'video',
    file: makeFile('sample.mp4', 'video/mp4'),
  });
  await store.addAnnotation({
    startUs: '1000000',
    endUs: '2000000',
    author: 'Alice',
    tags: ['穿帮'],
    note: '镜头抖动',
  });
  await store.addAnnotation({
    startUs: '3000000',
    endUs: '4000000',
    author: 'Bob',
    tags: ['字幕'],
    note: '错别字',
  });
  await store.setPlaybackPosition('2500000');
  await store.flush();
  await store.dispose();
  return { adapter, projectId };
}

describe('崩溃恢复', () => {
  let adapter: MemoryStorageAdapter;
  let projectId: string;

  beforeEach(async () => {
    const seeded = await seedProject();
    adapter = seeded.adapter;
    projectId = seeded.projectId;
  });

  it('重新打开（模拟重启）后完整恢复项目、批注和播放位置', async () => {
    const reopened = new ProjectStore(adapter);
    reopened._shutdownChannel();
    await reopened.init();
    await reopened.openProject(projectId);

    const state = reopened.getSnapshot();
    expect(state.project).not.toBeNull();
    expect(state.project!.meta.name).toBe('崩溃恢复测试');
    expect(state.project!.annotations).toHaveLength(2);
    expect(state.project!.playbackPositionUs).toBe('2500000');

    const a = state.project!.annotations[0];
    expect(a.author).toBe('Alice');
    expect(a.startUs).toBe('1000000');
    expect(a.endUs).toBe('2000000');
    expect(a.tags).toContain('穿帮');
  });

  it('每条事件以原子记录追加，写入失败不会产生半条批注', async () => {
    const store = new ProjectStore(adapter);
    store._shutdownChannel();
    await store.init();
    await store.openProject(projectId);

    const eventsBefore = adapter._peekEvents(projectId);
    const countBefore = eventsBefore.length;

    adapter.faults.appendError = new QuotaExceededStorageError('模拟磁盘满');

    await expect(
      store.addAnnotation({
        startUs: '5000000',
        endUs: '6000000',
        author: 'Ghost',
        tags: [],
        note: '不应存在',
      }),
    ).rejects.toBeTruthy();

    // 注入故障后：适配器中没有新增任何事件
    const eventsAfter = adapter._peekEvents(projectId);
    expect(eventsAfter).toHaveLength(countBefore);
    expect(eventsAfter.find((e) => e.type === 'annotation-created' && (e as { annotation?: { author?: string } }).annotation?.author === 'Ghost')).toBeUndefined();

    // store 中也没有这条批注（状态保持一致）
    const state = store.getSnapshot();
    expect(state.project!.annotations.find((x) => x.author === 'Ghost')).toBeUndefined();
    expect(state.error).not.toBeNull();

    // 清除故障后可以继续写入
    adapter.faults.appendError = undefined;
    await store.addAnnotation({
      startUs: '7000000',
      endUs: '8000000',
      author: 'Carol',
      tags: ['恢复'],
      note: '故障后写入',
    });
    const state2 = store.getSnapshot();
    expect(state2.project!.annotations).toHaveLength(3);
    expect(state2.project!.annotations.find((x) => x.author === 'Carol')).toBeTruthy();
  });

  it('事件 seq 严格单调递增且唯一，不存在半条/乱序', async () => {
    const events = adapter._peekEvents(projectId);
    const seqs = events.map((e) => e.seq);
    const unique = new Set(seqs);
    expect(unique.size).toBe(seqs.length);
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBe(seqs[i - 1] + 1);
    }
  });

  it('批注 ID 稳定唯一，删除后新建不会复用旧 ID', async () => {
    const store = new ProjectStore(adapter);
    store._shutdownChannel();
    await store.init();
    await store.openProject(projectId);

    const target = store.getSnapshot().project!.annotations[0];
    const oldId = target.id;
    await store.deleteAnnotation(oldId);
    await store.addAnnotation({
      startUs: '9000000',
      endUs: '9500000',
      author: 'Dave',
      tags: [],
      note: '新批注',
    });

    const ids = store.getSnapshot().project!.annotations.map((a) => a.id);
    expect(ids).not.toContain(oldId);
    expect(new Set(ids).size).toBe(ids.length);

    // 事件流中，被删除的批注 ID 也不会被新记录复用
    const allAnnoIds = adapter
      ._peekEvents(projectId)
      .filter(
        (e): e is Extract<ProjectEvent, { type: 'annotation-created' }> =>
          e.type === 'annotation-created',
      )
      .map((e) => e.annotation.id);
    expect(new Set(allAnnoIds).size).toBe(allAnnoIds.length);
  });

  it('冲突解决事件本身也是持久化事件，重开后冲突不会再次出现', async () => {
    // 制造两个并发更新（不通过广播同步）
    const storeA = new ProjectStore(adapter);
    storeA._shutdownChannel();
    await storeA.init();
    await storeA.openProject(projectId);

    const storeB = new ProjectStore(adapter);
    storeB._shutdownChannel();
    await storeB.init();
    await storeB.openProject(projectId);

    const annoId = storeA.getSnapshot().project!.annotations[0].id;
    await storeA.updateAnnotation(annoId, { note: 'A 的修改' });
    await storeB.updateAnnotation(annoId, { note: 'B 的修改' });

    // 用第三个 store 加载，应看到冲突
    const storeC = new ProjectStore(adapter);
    storeC._shutdownChannel();
    await storeC.init();
    await storeC.openProject(projectId);
    expect(storeC.getSnapshot().conflicts).toHaveLength(1);

    const keptEvent = storeC
      .getSnapshot()
      .conflicts[0].variants.find((v) => v.resultingAnnotation?.note === 'A 的修改')!;
    await storeC.resolveConflict(annoId, keptEvent.eventId);
    expect(storeC.getSnapshot().conflicts).toHaveLength(0);
    expect(storeC.getSnapshot().project!.annotations.find((a) => a.id === annoId)!.note).toBe(
      'A 的修改',
    );

    // 重新打开，冲突已解决，不再出现
    const storeD = new ProjectStore(adapter);
    storeD._shutdownChannel();
    await storeD.init();
    await storeD.openProject(projectId);
    expect(storeD.getSnapshot().conflicts).toHaveLength(0);
    expect(storeD.getSnapshot().project!.annotations.find((a) => a.id === annoId)!.note).toBe(
      'A 的修改',
    );
  });
});

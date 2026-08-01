import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../storage/memory';
import { ProjectStore } from '../store/projectStore';
import { areConcurrent, detectConflicts } from '../store/conflict';
import type { ProjectEvent } from '../types';

function makeFile(name: string, type: string): File {
  return new File([new Blob(['x'], { type })], name, { type });
}

function baseEvent(overrides: Partial<ProjectEvent>): ProjectEvent {
  return {
    id: 'e-' + Math.random().toString(36).slice(2),
    seq: 0,
    instanceId: 'win-a',
    baseSeq: 0,
    wallClock: Date.now(),
    type: 'playback-moved',
    positionUs: '0',
    ...overrides,
  } as ProjectEvent;
}

describe('双窗口并发冲突', () => {
  let adapter: MemoryStorageAdapter;
  let projectId: string;
  let annoId: string;

  beforeEach(async () => {
    adapter = new MemoryStorageAdapter();
    const setup = new ProjectStore(adapter);
    setup._shutdownChannel();
    await setup.init();
    projectId = await setup.createProject({
      name: '冲突测试',
      mediaKind: 'video',
      file: makeFile('a.mp4', 'video/mp4'),
    });
    annoId = await setup.addAnnotation({
      startUs: '1000000',
      endUs: '2000000',
      author: 'Orig',
      tags: ['t1'],
      note: '原始备注',
    });
    await setup.dispose();
  });

  it('happened-before 判定：互相未观察到对方即为并发', () => {
    const a = baseEvent({ seq: 3, baseSeq: 2, instanceId: 'win-a' });
    const b = baseEvent({ seq: 4, baseSeq: 2, instanceId: 'win-b' });
    expect(areConcurrent(a, b)).toBe(true);

    const b2 = baseEvent({ seq: 4, baseSeq: 3, instanceId: 'win-b' });
    expect(areConcurrent(a, b2)).toBe(false); // b2 已观察到 a
  });

  it('两个窗口对同一批注并发修改会被检测为冲突，且不静默覆盖', async () => {
    const winA = new ProjectStore(adapter);
    winA._shutdownChannel();
    await winA.init();
    await winA.openProject(projectId);

    const winB = new ProjectStore(adapter);
    winB._shutdownChannel();
    await winB.init();
    await winB.openProject(projectId);

    await winA.updateAnnotation(annoId, { note: 'A 改成这样' });
    await winB.updateAnnotation(annoId, { note: 'B 改成那样' });

    // 两个窗口各自视图都不会"吞掉"对方——它们在重新加载后能看到冲突
    await winA.openProject(projectId);
    expect(winA.getSnapshot().conflicts).toHaveLength(1);
    const conflict = winA.getSnapshot().conflicts[0];
    expect(conflict.annotationId).toBe(annoId);
    expect(conflict.variants).toHaveLength(2);

    const summaries = conflict.variants.map((v) => v.summary);
    expect(summaries.some((s) => s.includes('note'))).toBe(true);

    // 两个版本都被保留为可选方案
    const notes = conflict.variants.map((v) => v.resultingAnnotation?.note);
    expect(notes).toContain('A 改成这样');
    expect(notes).toContain('B 改成那样');
  });

  it('不同批注的并发修改自动合并，不产生冲突', async () => {
    const winA = new ProjectStore(adapter);
    winA._shutdownChannel();
    await winA.init();
    await winA.openProject(projectId);

    const winB = new ProjectStore(adapter);
    winB._shutdownChannel();
    await winB.init();
    await winB.openProject(projectId);

    await winA.addAnnotation({
      startUs: '5000000',
      endUs: '6000000',
      author: 'A',
      tags: [],
      note: 'A 的新批注',
    });
    await winB.addAnnotation({
      startUs: '7000000',
      endUs: '8000000',
      author: 'B',
      tags: [],
      note: 'B 的新批注',
    });

    const reader = new ProjectStore(adapter);
    reader._shutdownChannel();
    await reader.init();
    await reader.openProject(projectId);
    expect(reader.getSnapshot().conflicts).toHaveLength(0);
    expect(reader.getSnapshot().project!.annotations).toHaveLength(3);
  });

  it('删除与更新并发时，两个方案（删除/保留更新）都呈现给用户', async () => {
    const winA = new ProjectStore(adapter);
    winA._shutdownChannel();
    await winA.init();
    await winA.openProject(projectId);

    const winB = new ProjectStore(adapter);
    winB._shutdownChannel();
    await winB.init();
    await winB.openProject(projectId);

    await winA.updateAnnotation(annoId, { status: 'resolved' });
    await winB.deleteAnnotation(annoId);

    const reader = new ProjectStore(adapter);
    reader._shutdownChannel();
    await reader.init();
    await reader.openProject(projectId);
    expect(reader.getSnapshot().conflicts).toHaveLength(1);
    const variants = reader.getSnapshot().conflicts[0].variants;
    const hasDelete = variants.some((v) => v.resultingAnnotation === null);
    const hasUpdate = variants.some((v) => v.resultingAnnotation?.status === 'resolved');
    expect(hasDelete).toBe(true);
    expect(hasUpdate).toBe(true);
  });

  it('解决冲突后，被丢弃方的修改不会再影响状态', async () => {
    const winA = new ProjectStore(adapter);
    winA._shutdownChannel();
    await winA.init();
    await winA.openProject(projectId);
    const winB = new ProjectStore(adapter);
    winB._shutdownChannel();
    await winB.init();
    await winB.openProject(projectId);

    await winA.updateAnnotation(annoId, { author: 'AAA' });
    await winB.updateAnnotation(annoId, { author: 'BBB' });

    await winA.openProject(projectId);
    const kept = winA
      .getSnapshot()
      .conflicts[0].variants.find((v) => v.resultingAnnotation?.author === 'AAA')!;
    await winA.resolveConflict(annoId, kept.eventId);

    expect(winA.getSnapshot().project!.annotations.find((a) => a.id === annoId)!.author).toBe(
      'AAA',
    );
    // 事件流中存在 conflict-resolved 事件，记录了保留/丢弃的事件 ID
    const resolvedEvents = adapter
      ._peekEvents(projectId)
      .filter((e) => e.type === 'conflict-resolved');
    expect(resolvedEvents).toHaveLength(1);
  });

  it('同一窗口顺序产生的事件不会被误判为并发', () => {
    const e1 = baseEvent({ seq: 2, baseSeq: 1, instanceId: 'win-a' });
    const e2 = baseEvent({ seq: 3, baseSeq: 2, instanceId: 'win-a' });
    expect(areConcurrent(e1, e2)).toBe(false);
    expect(detectConflicts([e1, e2])).toHaveLength(0);
  });
});

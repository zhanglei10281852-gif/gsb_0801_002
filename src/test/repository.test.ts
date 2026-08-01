import { describe, expect, it } from 'vitest';
import { ProjectRepository } from '../services/ProjectRepository';
import { MemoryStorageAdapter } from '../services/storage/MemoryStorageAdapter';
import { reduceOperations } from '../state/projectReducer';
import {
  microsecondsFromSeconds,
  microsecondsToSeconds,
  asMicrosecondString
} from '../model/time';

function file(name: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'video/mp4', lastModified: 1 });
}

async function createRepository(label = '窗口 A') {
  const storage = new MemoryStorageAdapter();
  await storage.init();
  const clientId = await storage.getClientId();
  await storage.setClientLabel(label);
  const clientLabel = await storage.getClientLabel();
  const repository = new ProjectRepository(storage, clientId, clientLabel);
  return { repository, storage };
}

describe('崩溃恢复', () => {
  it('从完整操作记录重建项目、批注和播放位置，且不会出现半条批注', async () => {
    const { repository, storage } = await createRepository();
    const projectId = await repository.createProject({ name: '恢复测试', file: file('a.mp4') });
    await repository.setPosition('12345678');
    const annotationId = await repository.addAnnotation({
      start: asMicrosecondString('1000000'),
      end: asMicrosecondString('2500000'),
      author: '剪辑师',
      status: 'open',
      tags: ['噪声', '现场'],
      body: '这里有爆破音'
    });
    await repository.setPosition('3000000');

    const operations = await storage.getOperations(projectId);
    const reopened = reduceOperations(operations);
    expect(reopened.project?.name).toBe('恢复测试');
    expect(reopened.position).toBe('3000000');
    const annotation = reopened.annotations.get(annotationId);
    expect(annotation?.type).toBe('annotation.add');
    if (annotation?.type === 'annotation.add') {
      expect(annotation.annotation).toMatchObject({
        id: annotationId,
        start: '1000000',
        end: '2500000',
        author: '剪辑师',
        status: 'open',
        tags: ['噪声', '现场'],
        body: '这里有爆破音'
      });
      expect(annotation.annotation.deleted).toBeUndefined();
    }
  });
});

describe('双窗口冲突', () => {
  it('两个窗口并发修改同一条批注时保留双方来源，并可通过冲突解决操作收敛', async () => {
    const { storage } = await createRepository();
    const windowA = new ProjectRepository(storage, 'client-a', '窗口 A');
    const windowB = new ProjectRepository(storage, 'client-b', '窗口 B');
    const projectId = await windowA.createProject({ name: '冲突测试', file: file('b.mp4') });
    const annotationId = await windowA.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('1000000'),
      author: 'A',
      status: 'draft',
      tags: [],
      body: '原始内容'
    });
    await windowB.openProject(projectId);

    await Promise.all([
      windowA.updateAnnotation(annotationId, { status: 'resolved', body: 'A 认为已解决' }),
      windowB.updateAnnotation(annotationId, { status: 'rejected', body: 'B 认为需驳回' })
    ]);

    const operations = await storage.getOperations(projectId);
    const merged = reduceOperations(operations);
    const conflict = merged.conflicts.find((item) => item.annotationId === annotationId);
    expect(conflict).toBeTruthy();
    expect(conflict?.versions).toHaveLength(2);
    expect(conflict?.versions.map((version) => version.clientId).sort()).toEqual(['client-a', 'client-b']);
    expect(conflict?.versions.some((version) => version.annotation.body === 'A 认为已解决')).toBe(true);
    expect(conflict?.versions.some((version) => version.annotation.body === 'B 认为需驳回')).toBe(true);

    const chosen = conflict!.versions.find((version) => version.clientId === 'client-b')!.annotation;
    await windowA.resolveConflict(annotationId, chosen);
    const resolved = reduceOperations(await storage.getOperations(projectId));
    expect(resolved.conflicts).toHaveLength(0);
    const winner = Array.from(resolved.annotations.values()).find((operation) =>
      'annotation' in operation && operation.annotation.id === annotationId
    );
    expect(winner?.type).toBe('conflict.resolve');
  });
});

describe('时间精度', () => {
  it('所有媒体时间使用十进制字符串整数微秒，并能精确往返', () => {
    const values = [0, 0.000001, 1.234567, 12.999999, 3599.999999, 86399.000001];
    for (const seconds of values) {
      const micros = microsecondsFromSeconds(seconds);
      expect(/^\d+$/.test(micros)).toBe(true);
      expect(microsecondsToSeconds(micros)).toBeCloseTo(seconds, 6);
    }
    expect(microsecondsFromSeconds(1.2345678)).toBe('1234568');
    expect(microsecondsFromSeconds(0.1 + 0.2)).toBe('300000');
  });
});

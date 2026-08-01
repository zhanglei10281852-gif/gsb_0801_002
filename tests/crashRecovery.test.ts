/**
 * 崩溃恢复测试：
 * - op 已落库、应用前崩溃 → 重开时重放，批注完整出现
 * - 应用事务中途崩溃 → 整体回滚，不留「半条批注」，恢复后依然完整
 * - 恢复可重复执行（幂等）
 * - 批注 id 永不复用
 */

import { describe, expect, it } from 'vitest';
import type { Annotation } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { MemoryBackend, STORES } from '../src/storage/memoryBackend';

function makeAnnotation(projectId: string, id: string, over: Partial<Annotation> = {}): Annotation {
  return {
    id,
    projectId,
    startUs: '1000000',
    endUs: '2500000',
    author: '张三',
    status: 'open',
    tags: ['现场'],
    note: '原始批注',
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
    ...over,
  };
}

async function setup(backend = new MemoryBackend()) {
  const adapter = new StorageCore(backend);
  const project = await adapter.createProject(
    { name: 'demo', mediaKind: 'video', mediaName: 'a.mp4', mediaSize: 1, durationUs: '60000000' },
    new Blob(['x']),
    'tab-A',
  );
  return { backend, adapter, project };
}

const countAnnotations = (backend: MemoryBackend, projectId: string) =>
  backend.transact([STORES.annotations], 'readonly', async (tx) => {
    const all = await tx.getAllByProject<Annotation>(STORES.annotations, projectId);
    return all.filter((a) => !a.deleted).length;
  });

describe('崩溃恢复（WAL）', () => {
  it('op 落库后、应用前崩溃：重开时重放，批注完整恢复', async () => {
    const { backend, adapter, project } = await setup();
    const annId = await adapter.allocateAnnotationId(project.id);

    // 第一步完成（op 已持久化为 pending），随后浏览器被杀——applyOp 从未执行。
    const op = await adapter.appendOp(
      project.id,
      'tab-A',
      'annotation.put',
      makeAnnotation(project.id, annId),
      null,
    );
    expect(await countAnnotations(backend, project.id)).toBe(0);

    // 模拟重新打开：全新的适配器实例走恢复流程。
    const reopened = new StorageCore(backend);
    const replayed = await reopened.recover(project.id);
    expect(replayed.map((o) => o.seq)).toEqual([op.seq]);

    const snap = await reopened.loadProject(project.id);
    expect(snap.annotations).toHaveLength(1);
    expect(snap.annotations[0]).toMatchObject({ id: annId, note: '原始批注', rev: op.seq });
  });

  it('应用事务中途崩溃：整体回滚，恢复后没有半条批注', async () => {
    const { backend, adapter, project } = await setup();
    const annId = await adapter.allocateAnnotationId(project.id);
    const op = await adapter.appendOp(
      project.id,
      'tab-A',
      'annotation.put',
      makeAnnotation(project.id, annId),
      null,
    );

    // 应用事务提交前崩溃 → 事务回滚。
    backend.failNextCommit = () => new Error('process killed');
    await expect(adapter.applyOp(op)).rejects.toThrow('process killed');

    // 回滚验证：批注不存在，op 仍是 pending（恢复依据还在）。
    expect(await countAnnotations(backend, project.id)).toBe(0);

    const reopened = new StorageCore(backend);
    await reopened.recover(project.id);
    const snap = await reopened.loadProject(project.id);
    // 恰好一条完整批注，不多不少。
    expect(snap.annotations).toHaveLength(1);
    expect(snap.annotations[0].id).toBe(annId);
    expect(snap.annotations[0].startUs).toBe('1000000');
  });

  it('恢复是幂等的：重复 recover 不产生重复数据', async () => {
    const { adapter, project } = await setup();
    const annId = await adapter.allocateAnnotationId(project.id);
    await adapter.appendOp(
      project.id,
      'tab-A',
      'annotation.put',
      makeAnnotation(project.id, annId),
      null,
    );
    const first = await adapter.recover(project.id);
    const second = await adapter.recover(project.id);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
    const snap = await adapter.loadProject(project.id);
    expect(snap.annotations).toHaveLength(1);
  });

  it('播放位置在重开后恢复', async () => {
    const { backend, adapter, project } = await setup();
    await adapter.savePlayback({ projectId: project.id, positionUs: '42123456', updatedAtUs: '0' });
    const reopened = new StorageCore(backend);
    const snap = await reopened.loadProject(project.id);
    expect(snap.playback?.positionUs).toBe('42123456');
  });

  it('批注 id 一旦分配绝不复用（删除后亦然）', async () => {
    const { adapter, project } = await setup();
    const id1 = await adapter.allocateAnnotationId(project.id);
    await adapter.localMutate(
      project.id,
      'tab-A',
      'annotation.put',
      makeAnnotation(project.id, id1),
      null,
    );
    await adapter.localMutate(project.id, 'tab-A', 'annotation.delete', { id: id1 }, 1);

    const seen = new Set([id1]);
    for (let i = 0; i < 50; i++) {
      const id = await adapter.allocateAnnotationId(project.id);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    // 删除是墓碑而非抹除：被删 id 的记录仍在库中，不会被复活。
    const snap = await adapter.loadProject(project.id);
    expect(snap.annotations.find((a) => a.id === id1)).toBeUndefined();
  });
});

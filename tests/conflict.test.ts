/**
 * 双窗口并发冲突测试：
 * - 两个窗口基于同一版本各自修改 → 后到者不能静默覆盖，生成冲突
 * - 冲突双方版本都完整可见（可追溯来源窗口）
 * - 用户处理后内容落库，双方收敛，没有任何一边被吞掉
 * - 删除 vs 编辑同样冲突
 * - 窗口间通过 opsSince 补齐后达成一致
 */

import { describe, expect, it } from 'vitest';
import type { Annotation } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { MemoryBackend } from '../src/storage/memoryBackend';

function ann(projectId: string, id: string, over: Partial<Annotation> = {}): Annotation {
  return {
    id,
    projectId,
    startUs: '1000000',
    endUs: '2500000',
    author: '张三',
    status: 'open',
    tags: [],
    note: 'v0',
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
    ...over,
  };
}

async function setupTwoWindows() {
  const backend = new MemoryBackend();
  const winA = new StorageCore(backend);
  const winB = new StorageCore(backend);
  const project = await winA.createProject(
    { name: 'demo', mediaKind: 'video', mediaName: 'a.mp4', mediaSize: 1, durationUs: '60000000' },
    new Blob(['x']),
    'tab-A',
  );
  const annId = await winA.allocateAnnotationId(project.id);
  const created = await winA.localMutate(
    project.id,
    'tab-A',
    'annotation.put',
    ann(project.id, annId),
    null,
  );
  return { backend, winA, winB, project, annId, baseRev: created.op.seq };
}

describe('双窗口并发', () => {
  it('同一条批注被两个窗口同时编辑：不静默覆盖，生成可追溯冲突', async () => {
    const { winA, winB, project, annId, baseRev } = await setupTwoWindows();

    // 窗口 A 先改（正常落库）。
    const a = await winA.localMutate(
      project.id,
      'tab-A',
      'annotation.put',
      ann(project.id, annId, { note: 'A 的修改', rev: baseRev }),
      baseRev,
    );
    expect(a.applied).toBe(true);

    // 窗口 B 基于过期的 baseRev 同时改 → 冲突而不是覆盖。
    const b = await winB.localMutate(
      project.id,
      'tab-B',
      'annotation.put',
      ann(project.id, annId, { note: 'B 的修改', author: '李四', rev: baseRev }),
      baseRev,
    );
    expect(b.applied).toBe(false);
    expect(b.conflict).not.toBeNull();
    expect(b.conflict!.local.note).toBe('A 的修改');
    expect(b.conflict!.incoming.note).toBe('B 的修改');
    expect(b.conflict!.incomingTabId).toBe('tab-B'); // 来源可追溯

    // 生效的仍是 A 的版本：B 的内容没有被吞，也没有覆盖 A。
    const snap = await winA.loadProject(project.id);
    expect(snap.annotations[0].note).toBe('A 的修改');
    expect(snap.conflicts).toHaveLength(1);
  });

  it('用户采用对方版本后：双方收敛，内容完整落库', async () => {
    const { winA, winB, project, annId, baseRev } = await setupTwoWindows();
    await winA.localMutate(
      project.id,
      'tab-A',
      'annotation.put',
      ann(project.id, annId, { note: 'A 的修改', rev: baseRev }),
      baseRev,
    );
    const b = await winB.localMutate(
      project.id,
      'tab-B',
      'annotation.put',
      ann(project.id, annId, { note: 'B 的修改', rev: baseRev }),
      baseRev,
    );

    const resolved = await winA.resolveConflict(b.conflict!.id, 'tab-A', { choice: 'incoming' });
    expect(resolved.applied).toBe(true);

    // 本地直接生效 + B 窗口通过 opsSince 补齐，两边看到同一份内容。
    const snapA = await winA.loadProject(project.id);
    expect(snapA.annotations[0].note).toBe('B 的修改');
    expect(snapA.conflicts).toHaveLength(0);

    const missed = await winB.appliedOpsSince(project.id, b.op.seq);
    for (const op of missed) await winB.applyRemoteOp(op);
    const snapB = await winB.loadProject(project.id);
    expect(snapB.annotations[0].note).toBe('B 的修改');
    expect(snapB.annotations[0].rev).toBe(snapA.annotations[0].rev);
  });

  it('用户编辑后合并：合并内容成为最终版本', async () => {
    const { winA, winB, project, annId, baseRev } = await setupTwoWindows();
    await winA.localMutate(
      project.id,
      'tab-A',
      'annotation.put',
      ann(project.id, annId, { note: 'A 的修改', rev: baseRev }),
      baseRev,
    );
    const b = await winB.localMutate(
      project.id,
      'tab-B',
      'annotation.put',
      ann(project.id, annId, { note: 'B 的修改', rev: baseRev }),
      baseRev,
    );
    const merged = ann(project.id, annId, { note: 'A 的修改 + B 的补充', status: 'in-review' });
    await winA.resolveConflict(b.conflict!.id, 'tab-A', { choice: 'merged', annotation: merged });
    const snap = await winA.loadProject(project.id);
    expect(snap.annotations[0]).toMatchObject({ note: 'A 的修改 + B 的补充', status: 'in-review' });
  });

  it('删除与编辑并发：同样冲突而非互相吞掉', async () => {
    const { winA, winB, project, annId, baseRev } = await setupTwoWindows();
    // A 删除
    const del = await winA.localMutate(
      project.id,
      'tab-A',
      'annotation.delete',
      { id: annId },
      baseRev,
    );
    expect(del.applied).toBe(true);
    // B 同时编辑 → 冲突，incoming 完整保留
    const b = await winB.localMutate(
      project.id,
      'tab-B',
      'annotation.put',
      ann(project.id, annId, { note: 'B 不想删', rev: baseRev }),
      baseRev,
    );
    expect(b.applied).toBe(false);
    expect(b.conflict!.local.deleted).toBe(true);
    expect(b.conflict!.incoming.note).toBe('B 不想删');

    // 用户决定保留 B 的内容 → 批注恢复存在
    await winA.resolveConflict(b.conflict!.id, 'tab-A', { choice: 'incoming' });
    const snap = await winA.loadProject(project.id);
    expect(snap.annotations).toHaveLength(1);
    expect(snap.annotations[0].note).toBe('B 不想删');
  });

  it('正常（无并发）的远程 op 直接应用，不产生冲突', async () => {
    const { winA, winB, project, baseRev } = await setupTwoWindows();
    const ops = await winA.appliedOpsSince(project.id, 0);
    for (const op of ops) {
      const r = await winB.applyRemoteOp(op);
      expect(r.applied).toBe(true);
    }
    const snapB = await winB.loadProject(project.id);
    expect(snapB.annotations).toHaveLength(1);
    expect(snapB.annotations[0].rev).toBe(baseRev);
  });
});

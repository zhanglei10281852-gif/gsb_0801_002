/**
 * 审批快照与分支合并测试：
 * - 快照冻结后不可回写，之后修改只形成新修订
 * - 撤回审批可追溯（op 日志），冻结内容不变
 * - 版本比较以整数微秒定位
 * - 审批随审阅包跨机传播
 * - 旧版本分支包：谱系识别共同祖先、分支合并不覆盖、与批准快照差异明确
 */

import { describe, expect, it } from 'vitest';
import { diffAnnotations, summarizeDiff } from '../src/lib/diff';
import type { Annotation, Op } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { MemoryBackend } from '../src/storage/memoryBackend';
import { exportProjectPackage, PackageImporter } from '../src/transfer/importer';
import { parseAndValidatePackage, serializePackage } from '../src/transfer/package';

const noop = () => undefined;

function ann(projectId: string, id: string, note: string, over: Partial<Annotation> = {}): Annotation {
  return {
    id,
    projectId,
    startUs: '1000000',
    endUs: '2500000',
    author: '张三',
    status: 'open',
    tags: [],
    note,
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
    ...over,
  };
}

function machine() {
  return new StorageCore(new MemoryBackend());
}

async function seed(adapter: StorageCore, tabId: string, notes: string[]) {
  const project = await adapter.createProject(
    { name: '审批项目', mediaKind: 'video', mediaName: 's.mp4', mediaSize: 1, durationUs: '60000000' },
    new Blob(['x']),
    tabId,
  );
  const annIds: string[] = [];
  for (const note of notes) {
    const id = await adapter.allocateAnnotationId(project.id);
    annIds.push(id);
    await adapter.localMutate(project.id, tabId, 'annotation.put', ann(project.id, id, note), null);
  }
  return { projectId: project.id, annIds };
}

async function ship(pkgSource: Awaited<ReturnType<typeof exportProjectPackage>>, target: StorageCore) {
  const text = serializePackage(pkgSource);
  const parsed = await parseAndValidatePackage(text);
  return new PackageImporter(target).run(parsed, { onProgress: noop });
}

describe('审批快照', () => {
  it('冻结后不可回写：之后的修改只形成新修订，快照内容原样保留', async () => {
    const A = machine();
    const { projectId, annIds } = await seed(A, 'tab-A', ['原始批注']);
    await A.createApproval(projectId, 'tab-A', { label: '一审通过', approver: '负责人', note: '' });

    // 冻结后修改同一条批注 + 新增一条
    const snap1 = await A.loadProject(projectId);
    await A.localMutate(
      projectId,
      'tab-A',
      'annotation.put',
      { ...snap1.annotations[0], note: '冻结后的修改', status: 'resolved' },
      snap1.annotations[0].rev,
    );
    const id2 = await A.allocateAnnotationId(projectId);
    await A.localMutate(projectId, 'tab-A', 'annotation.put', ann(projectId, id2, '新增批注'), null);

    const snap2 = await A.loadProject(projectId);
    expect(snap2.approvals).toHaveLength(1);
    const frozen = snap2.approvals[0];
    expect(frozen.status).toBe('active');
    expect(frozen.annotations).toHaveLength(1);
    expect(frozen.annotations[0].note).toBe('原始批注'); // 未被回写
    expect(frozen.annotations[0].id).toBe(annIds[0]);
    expect(snap2.annotations).toHaveLength(2); // 当前状态正常演进

    // 与当前比较：1 条修改 + 1 条新增，区间定位是微秒字符串
    const entries = diffAnnotations(frozen.annotations, snap2.annotations);
    expect(summarizeDiff(entries)).toEqual({ added: 1, removed: 0, modified: 1 });
    const rangeChange = entries.find((e) => e.kind === 'modified')?.changes.find((c) => c.field === 'range');
    expect(rangeChange).toBeUndefined(); // 本轮没改区间
    const added = entries.find((e) => e.kind === 'added');
    expect(added?.target?.startUs).toBe('1000000');
  });

  it('区间修改的比较保留整数微秒字符串', async () => {
    const base = [ann('p', 'a1', 'x', { startUs: '3600123456', endUs: '3600999999' })];
    const target = [ann('p', 'a1', 'x', { startUs: '3600123457', endUs: '3600999999' })];
    const entries = diffAnnotations(base, target);
    expect(entries).toHaveLength(1);
    expect(entries[0].changes[0]).toEqual({
      field: 'range',
      from: '3600123456→3600999999',
      to: '3600123457→3600999999',
    });
  });

  it('撤回审批：状态可追溯，冻结内容不变，操作进入 op 日志', async () => {
    const A = machine();
    const { projectId } = await seed(A, 'tab-A', ['批注']);
    await A.createApproval(projectId, 'tab-A', { label: 'v1', approver: '负责人', note: '' });
    const before = await A.loadProject(projectId);
    const approvalId = before.approvals[0].id;

    await A.withdrawApproval(projectId, 'tab-A', approvalId);
    const after = await A.loadProject(projectId);
    expect(after.approvals[0].status).toBe('withdrawn');
    expect(after.approvals[0].withdrawnBy).toBe('tab-A');
    expect(after.approvals[0].annotations).toEqual(before.approvals[0].annotations); // 内容未动

    const ops: Op[] = await A.appliedOpsSince(projectId, 0);
    expect(ops.map((o) => o.kind)).toContain('approval.create');
    expect(ops.map((o) => o.kind)).toContain('approval.withdraw'); // 全程可追溯
  });

  it('审批随审阅包传播到另一台机器', async () => {
    const A = machine();
    const B = machine();
    const { projectId } = await seed(A, 'tab-A', ['批注一']);
    await A.createApproval(projectId, 'tab-A', { label: '一审', approver: '负责人', note: 'n' });

    const final = await ship(await exportProjectPackage(projectId, A), B);
    expect(final.stage).toBe('done');
    const snapB = await B.loadProject(projectId);
    expect(snapB.approvals).toHaveLength(1);
    expect(snapB.approvals[0]).toMatchObject({ label: '一审', approver: '负责人', status: 'active' });
    expect(snapB.approvals[0].annotations[0].note).toBe('批注一');
  });
});

describe('旧版本分支包合并', () => {
  it('谱系识别共同祖先，分支合并不覆盖当前项目，并标出与批准快照的差异', async () => {
    const A = machine();
    const B = machine();
    const { projectId, annIds } = await seed(A, 'tab-A', ['共同批注']);
    const pkgV1 = await exportProjectPackage(projectId, A);
    await ship(pkgV1, B); // B 拿到 v1

    // A 继续前进：批准快照 + 修改共同批注 + 新增批注
    await A.createApproval(projectId, 'tab-A', { label: '一审通过', approver: '负责人', note: '' });
    const snapA1 = await A.loadProject(projectId);
    await A.localMutate(
      projectId,
      'tab-A',
      'annotation.put',
      { ...snapA1.annotations[0], note: 'A 批准后修订' },
      snapA1.annotations[0].rev,
    );
    const idNew = await A.allocateAnnotationId(projectId);
    await A.localMutate(projectId, 'tab-A', 'annotation.put', ann(projectId, idNew, 'A 的新批注'), null);

    // B 基于旧版本工作：修改共同批注（与 A 并发）+ 新增自己的批注
    const snapB = await B.loadProject(projectId);
    await B.localMutate(
      projectId,
      'tab-B',
      'annotation.put',
      { ...snapB.annotations[0], note: 'B 基于旧版的修改' },
      snapB.annotations[0].rev,
    );
    const idB = await B.allocateAnnotationId(projectId);
    await B.localMutate(projectId, 'tab-B', 'annotation.put', ann(projectId, idB, 'B 的新批注'), null);

    // B 送回旧谱系的包 → A 先分析谱系
    const pkgB = await exportProjectPackage(projectId, B);
    const parsed = await parseAndValidatePackage(serializePackage(pkgB));
    const lineage = await A.analyzeImport(parsed);
    expect(lineage.hasProject).toBe(true);
    expect(lineage.ancestorIndex).toBe(0); // 共同祖先 = 第 1 条（创建共同批注的 op）
    expect(lineage.incomingCount).toBe(2); // B 的修改 + B 的新批注
    expect(lineage.localOnlyCount).toBe(3); // 审批 + A 修订 + A 新批注

    // 合并：不覆盖当前项目
    const final = await new PackageImporter(A).run(parsed, { onProgress: noop });
    expect(final.stage).toBe('done');
    const merged = await A.loadProject(projectId);

    const common = merged.annotations.find((a) => a.id === annIds[0]);
    expect(common?.note).toBe('A 批准后修订'); // A 的当前内容未被吞
    expect(merged.annotations.some((a) => a.id === idB)).toBe(true); // B 的新批注干净合入
    expect(merged.conflicts).toHaveLength(1); // 共同批注的并发修改 → 显式冲突
    expect(merged.conflicts[0].incoming.note).toBe('B 基于旧版的修改');

    // 与已批准快照的差异：修改（共同批注）+ 新增（A 新批注 + B 新批注）
    const approval = merged.approvals.find((a) => a.status === 'active')!;
    const summary = summarizeDiff(diffAnnotations(approval.annotations, merged.annotations));
    expect(summary).toEqual({ added: 2, removed: 0, modified: 1 });

    // B 的包里包含 A 的审批 op 吗？不包含（B 基于 v1）→ 合并后 A 的审批仍然只有本地这一个
    expect(merged.approvals).toHaveLength(1);
  });

  it('审批经包同步后再撤回，撤回也按谱系合入', async () => {
    const A = machine();
    const B = machine();
    const { projectId } = await seed(A, 'tab-A', ['批注']);
    await A.createApproval(projectId, 'tab-A', { label: 'v1', approver: '负责人', note: '' });
    await ship(await exportProjectPackage(projectId, A), B); // B 获得审批

    const snapB = await B.loadProject(projectId);
    expect(snapB.approvals[0].status).toBe('active');

    await A.withdrawApproval(projectId, 'tab-A', snapB.approvals[0].id);
    await ship(await exportProjectPackage(projectId, A), B); // 再次送回
    const after = await B.loadProject(projectId);
    expect(after.approvals[0].status).toBe('withdrawn');
    expect(after.approvals[0].annotations).toEqual(snapB.approvals[0].annotations);
  });
});

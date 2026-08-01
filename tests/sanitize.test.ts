/**
 * 脱敏审阅包测试：
 * - 盲化：不泄漏媒体信息、内部作者、机器/窗口标识
 * - 保留：opId 谱系、批注稳定 id、整数微秒定位、可验证来源关系
 * - 反馈回接：外部修改接回原项目谱系、已批准快照不可变、id 盐防冲突
 */

import { describe, expect, it } from 'vitest';
import { canonicalStringify, sha256HexOfText } from '../src/lib/hash';
import { isMicros } from '../src/lib/time';
import type { Annotation } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { MemoryBackend } from '../src/storage/memoryBackend';
import { exportProjectPackage, PackageImporter } from '../src/transfer/importer';
import { parseAndValidatePackage, serializePackage } from '../src/transfer/package';
import { buildSanitizedPackage, REDACTED_ACTOR } from '../src/transfer/sanitize';

const noop = () => undefined;

function ann(projectId: string, id: string, note: string, author = '张三'): Annotation {
  return {
    id,
    projectId,
    startUs: '1000000',
    endUs: '2500000',
    author,
    status: 'open',
    tags: ['内部标签'],
    note,
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
  };
}

const machine = () => new StorageCore(new MemoryBackend());

async function seedInternal() {
  const A = machine();
  const project = await A.createProject(
    { name: '对外协作项目', mediaKind: 'video', mediaName: 'secret-scene.mp4', mediaSize: 99, durationUs: '90000000' },
    new Blob(['secret-media']),
    'tab-A',
  );
  const mk = async (note: string, author = '张三') => {
    const id = await A.allocateAnnotationId(project.id);
    await A.localMutate(project.id, 'tab-A', 'annotation.put', ann(project.id, id, note, author), null);
    return id;
  };
  const id1 = await mk('第一批注');
  const id2 = await mk('第二批注', '李四');
  await A.createApproval(project.id, 'tab-A', { label: '对外一审', approver: '负责人王总', note: '内部备注' });
  const id3 = await mk('冻结后内部继续'); // 内部在冻结点之后继续前进
  const snap = await A.loadProject(project.id);
  const approvalV2 = await A.createApproval(project.id, 'tab-A', {
    label: '对外二审',
    approver: '负责人王总',
    note: '',
  });
  return { A, projectId: project.id, annIds: [id1, id2, id3], snap, approvalV2 };
}

describe('脱敏审阅包', () => {
  it('盲化媒体与内部作者，保留谱系、稳定 id 与微秒定位', async () => {
    const { A, annIds, approvalV2 } = await seedInternal();
    const approval2Id = (approvalV2.op.payload as { id: string }).id;
    const pkg = await buildSanitizedPackage(approval2Id, A);
    const text = serializePackage(pkg);

    // 不泄漏：文件名、媒体指纹、内部作者、审批人、机器标识
    const machineId = await A.getMachineId();
    expect(text).not.toContain('secret-scene.mp4');
    expect(text).not.toContain('secret-media');
    expect(text).not.toContain('张三');
    expect(text).not.toContain('李四');
    expect(text).not.toContain('负责人王总');
    expect(text).not.toContain('内部备注');
    expect(text).not.toContain(machineId);
    expect(pkg.origin.machineId).toBe(REDACTED_ACTOR);
    expect(pkg.ops.every((o) => o.tabId === REDACTED_ACTOR)).toBe(true);
    // opId 内含随机窗口令牌（不含任何用户身份），为谱系去重所必需，予以保留
    expect(pkg.media.sha256).toBeNull();
    expect(pkg.media.size).toBe(0);

    // 保留：谱系 opId、批注 id、整数微秒
    expect(pkg.ops.every((o) => typeof o.opId === 'string' && o.opId.length > 0)).toBe(true);
    const pkgAnnIds = pkg.ops
      .filter((o) => o.kind === 'annotation.put')
      .map((o) => (o.payload as Annotation).id);
    expect(pkgAnnIds).toEqual(expect.arrayContaining([annIds[0], annIds[1], annIds[2]]));
    for (const o of pkg.ops) {
      if (o.kind === 'annotation.put') {
        const a = o.payload as Annotation;
        expect(isMicros(a.startUs)).toBe(true);
        expect(isMicros(a.endUs)).toBe(true);
        expect(a.author).toBe(REDACTED_ACTOR);
      }
    }
    // 来源关系可验证
    expect(pkg.sanitized?.approvalId).toBe(approval2Id);
    expect(pkg.sanitized?.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    expect(pkg.project.externalSalt).toBeTruthy();
    // 包本身通过完整校验
    await expect(parseAndValidatePackage(text)).resolves.toBeTruthy();
  });

  it('外部反馈接回原谱系：祖先定位准确、快照不可变、id 盐防冲突', async () => {
    const { A, projectId, annIds } = await seedInternal();
    const before = await A.loadProject(projectId);
    const approval2 = before.approvals[1];

    // 派生脱敏包 → 外部机器 B 导入
    const pkg = await buildSanitizedPackage(approval2.id, A);
    const B = machine();
    const parsed = await parseAndValidatePackage(serializePackage(pkg));
    const done = await new PackageImporter(B).run(parsed, { onProgress: noop });
    expect(done.stage).toBe('done');

    const snapB = await B.loadProject(projectId);
    expect(snapB.project.sanitizedFrom?.approvalId).toBe(approval2.id);
    expect(snapB.annotations).toHaveLength(3); // 冻结点前的三条批注

    // 外部围绕同一时间线给意见（新批注 id 带盐）
    const extId = await B.allocateAnnotationId(projectId);
    expect(extId.endsWith(`_${pkg.project.externalSalt}`)).toBe(true);
    const extAnn = ann(projectId, extId, '外部意见：此处需复查', '外部人员');
    await B.localMutate(projectId, 'tab-B', 'annotation.put', extAnn, null);
    // 外部对已有批注补充状态
    const target = snapB.annotations.find((a) => a.id === annIds[0])!;
    await B.localMutate(
      projectId,
      'tab-B',
      'annotation.put',
      { ...target, note: '外部补充意见', status: 'in-review' },
      target.rev,
    );

    // 内部同期新分配的 id 与外部不冲突
    const internalId = await A.allocateAnnotationId(projectId);
    expect(internalId).not.toBe(extId);

    // B 送回 → A 验证来源并导入
    const feedback = await exportProjectPackage(projectId, B);
    expect(feedback.sanitized?.approvalId).toBe(approval2.id); // 来源块随包带回
    const feedbackParsed = await parseAndValidatePackage(serializePackage(feedback));

    const lineage = await A.analyzeImport(feedbackParsed);
    expect(lineage.ancestorIndex).toBe(approval2.headSeq - 1); // 共同祖先 = 冻结点
    expect(lineage.incomingCount).toBe(2); // 外部的两条新 op

    // 来源验证（与导入对话框同一逻辑）
    const hash = await sha256HexOfText(canonicalStringify(approval2.annotations));
    expect(hash).toBe(feedbackParsed.sanitized!.snapshotHash);

    const final = await new PackageImporter(A).run(feedbackParsed, { onProgress: noop });
    expect(final.stage).toBe('done');

    const after = await A.loadProject(projectId);
    // 外部反馈合入
    expect(after.annotations.some((a) => a.id === extId && a.note === '外部意见：此处需复查')).toBe(true);
    // 已批准快照不可变：内容、审批人原样
    const approval2After = after.approvals.find((a) => a.id === approval2.id)!;
    expect(approval2After.approver).toBe('负责人王总');
    expect(approval2After.annotations).toEqual(approval2.annotations);
    expect(approval2After.status).toBe('active');
    // 内部在冻结点后的工作不受影响
    expect(after.annotations.some((a) => a.id === annIds[2])).toBe(true);
  });

  it('外部机器再派生的包仍指向原审批快照', async () => {
    const { A, projectId } = await seedInternal();
    const approval2 = (await A.loadProject(projectId)).approvals[1];
    const pkg = await buildSanitizedPackage(approval2.id, A);
    const B = machine();
    await new PackageImporter(B).run(await parseAndValidatePackage(serializePackage(pkg)), {
      onProgress: noop,
    });
    const reExported = await exportProjectPackage(projectId, B);
    expect(reExported.sanitized).toEqual(pkg.sanitized);
    expect(reExported.project.externalSalt).toBe(pkg.project.externalSalt);
  });
});

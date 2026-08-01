import { describe, expect, it } from 'vitest';
import { ProjectRepository } from '../services/ProjectRepository';
import { MemoryStorageAdapter } from '../services/storage/MemoryStorageAdapter';
import {
  compareAnnotationStates,
  compareWithApprovedSnapshot,
  findCommonAncestorOperations,
  getCurrentAnnotations
} from '../state/projectReducer';
import { asMicrosecondString } from '../model/time';
import { buildReviewPackage, parsePackage, serializePackage } from '../services/reviewPackageService';
import { ImportControllerImpl } from '../services/importController';

function file(name: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'video/mp4', lastModified: 1 });
}

async function createRepository(label: string, clientId: string) {
  const storage = new MemoryStorageAdapter();
  await storage.init();
  const repository = new ProjectRepository(storage, clientId, label);
  return { repository, storage };
}

describe('审批快照与版本比较', () => {
  it('冻结审批快照后，后续修改不会回写已批准内容，并可比较差异', async () => {
    const { repository } = await createRepository('负责人', 'lead');
    const projectId = await repository.createProject({ name: '审批测试', file: file('a.mp4') });
    const annotationId = await repository.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('1000000'),
      author: '剪辑',
      status: 'open',
      tags: ['音轨'],
      body: '初版问题'
    });

    const snapshotId = await repository.approveSnapshot('导演初审');
    const snapshot = repository.current.snapshots.find(
      (item) => item.snapshot.snapshotId === snapshotId
    );
    expect(snapshot?.withdrawn).toBe(false);
    expect(snapshot?.snapshot.annotationStates[annotationId].body).toBe('初版问题');

    await repository.updateAnnotation(annotationId, { body: '现场已修复', status: 'resolved' });
    const comparison = repository.compareWithSnapshot(snapshotId);
    expect(comparison).not.toBeNull();
    expect(comparison!.diffs).toHaveLength(1);
    expect(comparison!.diffs[0].kind).toBe('modified');
    expect(comparison!.diffs[0].fields).toContain('body');
    expect(comparison!.diffs[0].fields).toContain('status');

    const immutableBody = snapshot!.snapshot.annotationStates[annotationId].body;
    expect(immutableBody).toBe('初版问题');
  });

  it('撤回审批后快照不再作为有效审批，但仍保留追溯记录', async () => {
    const { repository } = await createRepository('负责人', 'lead');
    await repository.createProject({ name: '撤回测试', file: file('b.mp4') });
    const snapshotId = await repository.approveSnapshot('临时版本');
    await repository.withdrawApproval(snapshotId, '素材版本不对');
    const snapshot = repository.current.snapshots.find(
      (item) => item.snapshot.snapshotId === snapshotId
    );
    expect(snapshot?.withdrawn).toBe(true);
    expect(repository.current.approvedSnapshotIds).not.toContain(snapshotId);
  });

  it('批注差异使用整数微秒时间定位', async () => {
    const { repository } = await createRepository('负责人', 'lead');
    await repository.createProject({ name: '差异测试', file: file('c.mp4') });
    const id = await repository.addAnnotation({
      start: asMicrosecondString('1000000'),
      end: asMicrosecondString('2000000'),
      author: 'A',
      status: 'open',
      tags: [],
      body: 'before'
    });
    const snapshotId = await repository.approveSnapshot('v1');
    await repository.updateAnnotation(id, {
      start: asMicrosecondString('1000001'),
      end: asMicrosecondString('2000001')
    });
    const diffs = compareWithApprovedSnapshot(repository.current, snapshotId)!.diffs;
    expect(diffs[0].fields).toContain('start');
    expect(diffs[0].fields).toContain('end');
    expect(diffs[0].before!.start).toBe('1000000');
    expect(diffs[0].after!.start).toBe('1000001');
  });
});

describe('旧版本审阅包分支合并', () => {
  it('识别共同祖先，作为分支合并且标出与已批准快照的差异', async () => {
    const lead = await createRepository('负责人', 'lead');
    const projectId = await lead.repository.createProject({ name: '外勤交接', file: file('d.mp4') });
    const annotationId = await lead.repository.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('3000000'),
      author: 'A',
      status: 'open',
      tags: [],
      body: '共同祖先内容'
    });
    await lead.repository.approveSnapshot('已批准基线');

    const baseOperations = await lead.storage.getOperations(projectId);
    const oldPackage = buildReviewPackage({
      clientId: 'field',
      clientLabel: '外勤小组',
      project: lead.repository.current.project!,
      mediaFingerprint: { algorithm: 'sha-256', value: 'fp' },
      operations: baseOperations,
      approvedSnapshotIds: lead.repository.current.approvedSnapshotIds
    });

    await lead.repository.updateAnnotation(annotationId, { body: '负责人本地修订' });

    const fieldStorage = new MemoryStorageAdapter();
    await fieldStorage.init();
    for (const op of baseOperations) await fieldStorage.appendOperation(op, []);
    const fieldRepo = new ProjectRepository(fieldStorage, 'field', '外勤小组');
    await fieldRepo.openProject(projectId);
    await fieldRepo.updateAnnotation(annotationId, { body: '外勤旧版修订', status: 'resolved' });
    const incomingPackage = buildReviewPackage({
      clientId: 'field',
      clientLabel: '外勤小组',
      project: lead.repository.current.project!,
      mediaFingerprint: { algorithm: 'sha-256', value: 'fp' },
      operations: await fieldStorage.getOperations(projectId),
      approvedSnapshotIds: fieldRepo.current.approvedSnapshotIds
    });

    const analysis = lead.repository.analyzeIncomingPackage(incomingPackage);
    expect(analysis.commonAncestorCount).toBe(baseOperations.length);
    expect(analysis.localOnlyCount).toBeGreaterThan(0);
    expect(analysis.incomingOnlyCount).toBeGreaterThan(0);
    expect(analysis.diffsAgainstApproved).not.toBeNull();

    const localOperations = await lead.storage.getOperations(projectId);
    const family = findCommonAncestorOperations(localOperations, incomingPackage.operations);
    expect(family.common.length).toBe(baseOperations.length);
    expect(family.localOnly.length).toBeGreaterThan(0);
    expect(family.incomingOnly.length).toBeGreaterThan(0);

    const targetOperations = await lead.storage.getOperations(projectId);
    const controller = new ImportControllerImpl(
      lead.storage,
      incomingPackage,
      projectId,
      new Set(targetOperations.map((op) => op.id))
    );
    const result = await controller.start();
    expect(result.result.imported).toBeGreaterThan(0);
    expect(result.conflicts).toHaveLength(1);
  });

  it('审阅包包含谱系和已批准快照 ID，且同包重复导入幂等', async () => {
    const { repository, storage } = await createRepository('负责人', 'lead');
    const projectId = await repository.createProject({ name: '谱系测试', file: file('e.mp4') });
    await repository.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('1000000'),
      author: 'A',
      status: 'draft',
      tags: [],
      body: 'x'
    });
    await repository.approveSnapshot('基线');
    const pkg = repository.exportPackage({ algorithm: 'sha-256', value: 'fp' });
    expect(pkg.manifest.lineage).toHaveLength(pkg.operations.length);
    expect(pkg.manifest.approvedSnapshotIds).toHaveLength(1);

    const blob = serializePackage(pkg);
    const parsed = await parsePackage(blob);
    expect(parsed.package.manifest.lineage).toEqual(pkg.manifest.lineage);

    const target = new MemoryStorageAdapter();
    await target.init();
    const first = new ImportControllerImpl(
      target,
      parsed.package,
      projectId,
      new Set()
    );
    await first.start();
    const afterFirst = await target.getOperations(projectId);
    const second = new ImportControllerImpl(
      target,
      parsed.package,
      projectId,
      new Set(afterFirst.map((op) => op.id))
    );
    const repeat = await second.start();
    expect(repeat.result.imported).toBe(0);
  });
});

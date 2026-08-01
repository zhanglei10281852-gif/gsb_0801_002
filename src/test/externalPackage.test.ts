import { describe, expect, it } from 'vitest';
import { ProjectRepository } from '../services/ProjectRepository';
import { MemoryStorageAdapter } from '../services/storage/MemoryStorageAdapter';
import { parsePackage, serializePackage } from '../services/reviewPackageService';
import {
  buildRedactedReviewPackage,
  getPackageKind,
  normalizeIncomingOperations
} from '../services/externalPackageService';
import { ImportControllerImpl } from '../services/importController';
import { asMicrosecondString } from '../model/time';
import { getCurrentAnnotations } from '../state/projectReducer';

function file(name: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: 'video/mp4', lastModified: 1 });
}

async function createRepository(label: string, clientId: string) {
  const storage = new MemoryStorageAdapter();
  await storage.init();
  const repository = new ProjectRepository(storage, clientId, label);
  return { repository, storage };
}

describe('脱敏外部审阅包', () => {
  it('从审批快照导出的包不含原始作者、正文、标签或媒体本体，并保留可验证来源', async () => {
    const { repository } = await createRepository('负责人', 'lead');
    await repository.createProject({ name: '原项目', file: file('source.mp4') });
    await repository.addAnnotation({
      start: asMicrosecondString('1000000'),
      end: asMicrosecondString('2500000'),
      author: '内部剪辑师张三',
      status: 'open',
      tags: ['内部标签', '客户A'],
      body: '内部说明：这里有敏感问题'
    });
    const snapshotId = await repository.approveSnapshot('对外版本');
    const redacted = repository.exportRedactedPackage(snapshotId, {
      algorithm: 'sha-256',
      value: 'abc123fingerprint'
    });

    expect(getPackageKind(redacted)).toBe('redacted');
    expect(redacted.manifest.redactedFrom?.projectId).toBe(repository.current.project!.id);
    expect(redacted.manifest.redactedFrom?.snapshotId).toBe(snapshotId);
    expect(redacted.manifest.mediaFingerprint.value).toBe('abc123fingerprint');
    expect(redacted.manifest.project.media.kind).toBe('redacted');
    expect(redacted.manifest.project.media.size).toBe(0);

    const json = JSON.stringify(redacted);
    expect(json).not.toContain('内部剪辑师张三');
    expect(json).not.toContain('内部标签');
    expect(json).not.toContain('客户A');
    expect(json).not.toContain('内部说明');
    expect(json).not.toContain('source.mp4');
    expect(json).toContain('已脱敏参考');

    for (const operation of redacted.operations) {
      if (operation.type === 'annotation.add') {
        expect(operation.annotation.redactedReference).toBe(true);
        expect(operation.annotation.sourceAnnotationId).toBeTruthy();
        expect(operation.annotation.sourceSnapshotId).toBe(snapshotId);
      }
    }

    const parsed = await parsePackage(serializePackage(redacted));
    expect(parsed.package.manifest.redactedFrom).toBeTruthy();
  });

  it('外部反馈导回时跳过脱敏参考、重接谱系，并保持已批准快照不可变', async () => {
    const lead = await createRepository('负责人', 'lead');
    const projectId = await lead.repository.createProject({ name: '原项目', file: file('source.mp4') });
    const internalAnnotationId = await lead.repository.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('3000000'),
      author: '内部作者',
      status: 'open',
      tags: ['内部'],
      body: '内部批注'
    });
    const snapshotId = await lead.repository.approveSnapshot('基线');
    const redacted = lead.repository.exportRedactedPackage(snapshotId, {
      algorithm: 'sha-256',
      value: 'fp'
    });

    const external = await createRepository('外部协作者', 'external');
    const externalController = new ImportControllerImpl(
      external.storage,
      redacted,
      projectId,
      new Set(),
      []
    );
    await externalController.start();
    await external.repository.openProject(projectId);
    expect(external.repository.isExternalRedactedProject()).toBe(true);

    const externalFeedbackId = await external.repository.addAnnotation({
      start: asMicrosecondString('500000'),
      end: asMicrosecondString('1500000'),
      author: '外部审核员',
      status: 'open',
      tags: ['外部意见'],
      body: '这里建议调整节奏'
    });
    const feedbackPackage = external.repository.exportPackage({
      algorithm: 'sha-256',
      value: 'external-fp'
    });
    expect(getPackageKind(feedbackPackage)).toBe('redacted-feedback');

    const existing = await lead.storage.getOperations(projectId);
    const normalized = normalizeIncomingOperations(
      feedbackPackage.operations,
      existing,
      feedbackPackage.manifest.redactedFrom
    );
    expect(normalized.skippedRedactedReferenceIds.size).toBeGreaterThan(0);
    expect(normalized.operations.some((op) => op.type === 'annotation.add' && op.annotation.external)).toBe(true);

    const reimportController = new ImportControllerImpl(
      lead.storage,
      feedbackPackage,
      projectId,
      new Set(existing.map((op) => op.id)),
      existing
    );
    const result = await reimportController.start();
    expect(result.skippedRedactedReferenceCount).toBeGreaterThan(0);
    expect(result.reparentedExternalCount).toBeGreaterThan(0);

    await lead.repository.openProject(projectId);
    const feedback = lead.repository.getAnnotation(externalFeedbackId);
    expect(feedback?.external).toBe(true);
    expect(feedback?.body).toBe('这里建议调整节奏');
    expect(feedback?.author).toBe('外部审核员');

    const snapshotRecord = lead.repository.current.snapshots.find(
      (item) => item.snapshot.snapshotId === snapshotId
    );
    expect(snapshotRecord?.snapshot.annotationStates[internalAnnotationId].body).toBe('内部批注');
    expect(snapshotRecord?.snapshot.annotationStates[internalAnnotationId].author).toBe('内部作者');
  });

  it('所有定位字段在导出、导入和比较中保持整数微秒字符串', async () => {
    const { repository } = await createRepository('负责人', 'lead');
    await repository.createProject({ name: '微秒测试', file: file('time.mp4') });
    await repository.setPosition('123456789');
    await repository.addAnnotation({
      start: asMicrosecondString('123456789'),
      end: asMicrosecondString('987654321'),
      author: 'A',
      status: 'draft',
      tags: [],
      body: '精确区间'
    });
    const snapshotId = await repository.approveSnapshot('微秒基线');
    const redacted = repository.exportRedactedPackage(snapshotId, {
      algorithm: 'sha-256',
      value: 'fp'
    });

    for (const operation of redacted.operations) {
      if (operation.type === 'annotation.add') {
        expect(/^\d+$/.test(operation.annotation.start)).toBe(true);
        expect(/^\d+$/.test(operation.annotation.end)).toBe(true);
      }
      if (operation.type === 'position.set') {
        expect(/^\d+$/.test(operation.position)).toBe(true);
      }
    }
    expect(redacted.manifest.project.timelineDuration).toMatch(/^\d+$/);
  });

  it('脱敏参考批注在外部项目中不可修改或删除，外部项目不可审批', async () => {
    const { repository: lead } = await createRepository('负责人', 'lead');
    const projectId = await lead.createProject({ name: '原项目', file: file('a.mp4') });
    await lead.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('1000000'),
      author: '内部',
      status: 'open',
      tags: [],
      body: '内部内容'
    });
    const snapshotId = await lead.approveSnapshot('基线');
    const redacted = lead.exportRedactedPackage(snapshotId, {
      algorithm: 'sha-256',
      value: 'fp'
    });

    const { repository: external, storage: externalStorage } = await createRepository('外部', 'ext');
    const controller = new ImportControllerImpl(
      externalStorage,
      redacted,
      projectId,
      new Set(),
      []
    );
    await controller.start();
    await external.openProject(projectId);

    const refAnnotation = Array.from(
      getCurrentAnnotations(external.current).values()
    ).find((a) => a.redactedReference === true);
    expect(refAnnotation).toBeTruthy();

    await expect(
      external.updateAnnotation(refAnnotation!.id, { body: '试图修改' } as never)
    ).rejects.toThrow('脱敏参考批注不可修改');

    await expect(
      external.deleteAnnotation(refAnnotation!.id)
    ).rejects.toThrow('脱敏参考批注不可删除');

    await expect(
      external.approveSnapshot('外部试图审批')
    ).rejects.toThrow('外部脱敏项目不能创建审批快照');
  });

  it('脱敏包安全检查拒绝未脱敏内容', async () => {
    const { repository } = await createRepository('负责人', 'lead');
    await repository.createProject({ name: '项目', file: file('a.mp4') });
    await repository.addAnnotation({
      start: asMicrosecondString('0'),
      end: asMicrosecondString('1000000'),
      author: '内部',
      status: 'open',
      tags: [],
      body: '敏感'
    });
    const snapshotId = await repository.approveSnapshot('快照');
    const redacted = repository.exportRedactedPackage(snapshotId, {
      algorithm: 'sha-256',
      value: 'fp'
    });

    const tampered = JSON.parse(JSON.stringify(redacted)) as typeof redacted;
    for (const op of tampered.operations) {
      if (op.type === 'annotation.add' && op.annotation.redactedReference) {
        op.annotation.author = '泄露的内部作者';
        op.annotation.redactedReference = false;
      }
    }

    const { assertRedactedPackageSafety } = await import('../services/externalPackageService');
    expect(() => assertRedactedPackageSafety(tampered)).toThrow('未脱敏批注作者');
  });
});

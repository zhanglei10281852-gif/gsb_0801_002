import { describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../storage/memory';
import { ProjectStore } from '../store/projectStore';
import { reduceSnapshotState } from '../store/reducer';
import {
  buildAuthorAliases,
  parseAndVerifyPackage,
  PackageValidationError,
} from '../transport/package';
import type { RedactedReviewPackage } from '../types';

function makeFile(name: string, type: string, bytes = 10): File {
  return new File([new Uint8Array(bytes)], name, { type });
}

async function seedApprovedProject(): Promise<{
  store: ProjectStore;
  projectId: string;
  annotationId: string;
  snapshotId: string;
}> {
  const adapter = new MemoryStorageAdapter();
  const store = new ProjectStore(adapter);
  store._shutdownChannel();
  await store.init();
  const projectId = await store.createProject({
    name: '对外协作样片',
    mediaKind: 'video',
    file: makeFile('internal-secret.mp4', 'video/mp4'),
  });
  const annotationId = await store.addAnnotation({
    startUs: '1500000',
    endUs: '2500000',
    author: '张三',
    tags: ['穿帮'],
    note: '此处镜头抖动',
  });
  await store.addAnnotation({
    startUs: '5000000',
    endUs: '6000000',
    author: '李四',
    tags: ['字幕'],
    note: '字幕错别字',
  });
  await store.flush();
  const snapshotId = await store.approveSnapshot({
    name: '一审',
    approver: '王主管',
    note: '通过，发外部审阅',
  });
  return { store, projectId, annotationId, snapshotId };
}

describe('作者匿名化', () => {
  it('同一作者映射到相同别名，不同作者得到不同别名', () => {
    const map = buildAuthorAliases(['张三', '李四', '张三', '王五']);
    expect(map.get('张三')).toBe('审阅人 A');
    expect(map.get('李四')).toBe('审阅人 B');
    expect(map.get('王五')).toBe('审阅人 C');
    // 同一作者稳定
    expect(map.get('张三')).toBe('审阅人 A');
  });

  it('空作者名归为匿名', () => {
    const map = buildAuthorAliases(['', '  ']);
    expect(map.get('匿名')).toBe('审阅人 A');
  });
});

describe('脱敏审阅包构建', () => {
  it('不含内部作者真实姓名，仅含别名；保留批注 ID 与微秒定位', async () => {
    const { store, snapshotId } = await seedApprovedProject();
    const pkg = (await store.exportRedactedPackage(snapshotId)) as RedactedReviewPackage;

    expect(pkg.packageKind).toBe('redacted');
    expect(pkg.formatVersion).toBe(3);
    expect(pkg.baseSnapshotId).toBe(snapshotId);
    expect(pkg.derivedFromSnapshotId).toBe(snapshotId);
    expect(pkg.annotations.length).toBe(2);

    // 不包含真实作者姓名
    const raw = JSON.stringify(pkg);
    expect(raw).not.toContain('张三');
    expect(raw).not.toContain('李四');
    expect(raw).not.toContain('王主管');

    // 别名存在
    const aliases = pkg.annotations.map((a) => a.authorAlias);
    expect(aliases).toContain('审阅人 A');
    expect(aliases).toContain('审阅人 B');

    // 微秒定位与批注 ID 保留
    const a1 = pkg.annotations.find((a) => a.startUs === '1500000')!;
    expect(a1.endUs).toBe('2500000');
    expect(a1.note).toBe('此处镜头抖动');
    expect(a1.tags).toContain('穿帮');
    expect(a1.id).toBeTruthy();
  });

  it('不含媒体本体、不含完整事件日志、不泄露内部文件名', async () => {
    const { store, snapshotId } = await seedApprovedProject();
    const pkg = (await store.exportRedactedPackage(snapshotId)) as RedactedReviewPackage;

    const raw = JSON.stringify(pkg);
    // 不含事件日志
    expect((pkg as unknown as { events?: unknown }).events).toBeUndefined();
    // 不含媒体字节（包很小；媒体指纹文件名已擦除）
    expect(pkg.mediaFingerprint.name).toBe('source-media');
    expect(pkg.project.mediaName).toBe('source-media');
    expect(raw).not.toContain('internal-secret');
    // 保留指纹 hash/size 用于验证
    expect(pkg.mediaFingerprint.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(pkg.mediaFingerprint.size).toBeGreaterThan(0);
  });

  it('保留可验证的来源关系', async () => {
    const { store, snapshotId, projectId } = await seedApprovedProject();
    const pkg = (await store.exportRedactedPackage(snapshotId)) as RedactedReviewPackage;

    expect(pkg.project.id).toBe(projectId);
    expect(pkg.baseSnapshotId).toBe(snapshotId);
    expect(pkg.derivedFromSnapshotId).toBe(snapshotId);
    expect(pkg.packageId).toBeTruthy();
  });

  it('不能从已撤回的快照派生脱敏包', async () => {
    const { store, snapshotId } = await seedApprovedProject();
    await store.withdrawSnapshot(snapshotId, '重新修改');
    await expect(store.exportRedactedPackage(snapshotId)).rejects.toThrow(/撤回/);
  });

  it('篡改脱敏包任意字段会导致校验失败', async () => {
    const { store, snapshotId } = await seedApprovedProject();
    const pkg = await store.exportRedactedPackage(snapshotId);
    const tampered = { ...pkg, project: { ...pkg.project, name: '被篡改' } };
    await expect(
      parseAndVerifyPackage(JSON.stringify(tampered)),
    ).rejects.toBeInstanceOf(PackageValidationError);
  });
});

describe('脱敏包导入为外部审阅项目', () => {
  it('导入脱敏包创建独立项目，作者显示为匿名别名，微秒定位不变', async () => {
    const { store: storeA, snapshotId } = await seedApprovedProject();
    const redactedPkg = (await storeA.exportRedactedPackage(
      snapshotId,
    )) as RedactedReviewPackage;

    // 外部机器 B 导入脱敏包
    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();

    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(redactedPkg)], 'r.json', { type: 'application/json' }),
    );
    expect(summary.packageKind).toBe('redacted');
    expect(summary.annotationCount).toBe(2);

    await storeB.startImport(redactedPkg, summary);
    const sessionBefore = storeB.getSnapshot().importSession!;
    expect(sessionBefore.packageKind).toBe('redacted');
    expect(sessionBefore.redactedAnnotations).toHaveLength(2);

    await storeB.confirmImport();
    const after = storeB.getSnapshot();
    expect(after.importSession?.status).toBe('done');

    await storeB.openProject(redactedPkg.project.id);
    const projectB = storeB.getSnapshot().project!;
    // 批注数量一致
    expect(projectB.annotations).toHaveLength(2);
    // 作者是别名，不含真实姓名
    const authors = projectB.annotations.map((a) => a.author);
    expect(authors.join(',')).not.toContain('张三');
    expect(authors).toContain('审阅人 A');
    expect(authors).toContain('审阅人 B');
    // 微秒定位保留
    const a1 = projectB.annotations.find((a) => a.startUs === '1500000')!;
    expect(a1.endUs).toBe('2500000');
    // 标记为派生自脱敏包
    expect(projectB.meta.derivedFromRedactedPackageId).toBe(redactedPkg.packageId);
    expect(projectB.meta.baseSnapshotId).toBe(snapshotId);
  });
});

describe('外部反馈导回原项目谱系', () => {
  it('外部新增批注与修改导回后接到原项目，已批准快照不可变', async () => {
    // A 机：建立项目、审批、导出脱敏包
    const seeded = await seedApprovedProject();
    const storeA = seeded.store;
    const projectId = seeded.projectId;
    const snapshotId = seeded.snapshotId;
    const originalAnnoId = seeded.annotationId;
    const redactedPkg = (await storeA.exportRedactedPackage(
      snapshotId,
    )) as RedactedReviewPackage;

    // B 机：导入脱敏包，链接媒体，添加外部反馈
    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary: sumB } = await storeB.inspectPackageFile(
      new File([JSON.stringify(redactedPkg)], 'r.json', { type: 'application/json' }),
    );
    await storeB.startImport(redactedPkg, sumB);
    await storeB.confirmImport();
    await storeB.openProject(projectId);
    await storeB.relinkMedia(makeFile('copy.mp4', 'video/mp4'));

    // 外部审阅人修改已有批注的备注，并新增一条批注
    await storeB.updateAnnotation(originalAnnoId, { note: '外部意见：建议补拍' });
    const newAnnoId = await storeB.addAnnotation({
      startUs: '8000000',
      endUs: '9000000',
      author: '外部顾问 赵',
      tags: ['外部意见'],
      note: '这里灯光有问题',
    });
    await storeB.flush();

    // B 导出反馈完整包
    const feedbackPkg = await storeB.exportCurrentPackage();
    expect(feedbackPkg.packageKind).toBe('full');

    // A 机导入反馈包
    const { summary: sumA } = await storeA.inspectPackageFile(
      new File([JSON.stringify(feedbackPkg)], 'fb.json', { type: 'application/json' }),
    );
    await storeA.startImport(feedbackPkg, sumA);

    const session = storeA.getSnapshot().importSession!;
    // 应被识别为外部反馈
    expect(session.isExternalFeedback).toBe(true);
    expect(session.feedbackBaseSnapshotId).toBe(snapshotId);
    // 差异预览包含外部新增与修改
    expect(session.branchAnalysis?.incomingDiff).not.toBeNull();

    await storeA.confirmImport();
    const afterImport = storeA.getSnapshot();
    expect(afterImport.importSession?.status).toBe('done');

    await storeA.openProject(projectId);
    const projectA = storeA.getSnapshot().project!;

    // 外部新增批注已接入
    const newAnno = projectA.annotations.find((a) => a.id === newAnnoId);
    expect(newAnno).toBeTruthy();
    expect(newAnno!.author).toBe('外部顾问 赵');
    expect(newAnno!.note).toBe('这里灯光有问题');
    expect(newAnno!.startUs).toBe('8000000');
    expect(newAnno!.endUs).toBe('9000000');

    // 外部修改已应用到原批注
    const updated = projectA.annotations.find((a) => a.id === originalAnnoId)!;
    expect(updated.note).toBe('外部意见：建议补拍');

    // 已批准快照仍不可变：快照内容保持审批时的状态
    const loaded = await (
      storeA as unknown as { adapter: MemoryStorageAdapter }
    ).adapter.loadProject(projectId);
    const snapState = reduceSnapshotState(
      loaded.events,
      storeA.getSnapshot().snapshots.find((s) => s.snapshotId === snapshotId)!.tipEventId,
    );
    const snapAnno = snapState.annotations.find((a) => a.id === originalAnnoId)!;
    expect(snapAnno.note).toBe('此处镜头抖动');
  });

  it('反馈导回时不重复导入快照基线批注（合成事件被过滤）', async () => {
    const { store: storeA, snapshotId, projectId } = await seedApprovedProject();
    const redactedPkg = (await storeA.exportRedactedPackage(
      snapshotId,
    )) as RedactedReviewPackage;

    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(redactedPkg)], 'r.json', { type: 'application/json' }),
    );
    await storeB.startImport(redactedPkg, summary);
    await storeB.confirmImport();
    await storeB.openProject(projectId);
    await storeB.relinkMedia(makeFile('copy.mp4', 'video/mp4'));
    // B 不做任何修改直接导出反馈
    const feedbackPkg = await storeB.exportCurrentPackage();

    const { summary: sumA } = await storeA.inspectPackageFile(
      new File([JSON.stringify(feedbackPkg)], 'fb.json', { type: 'application/json' }),
    );
    await storeA.startImport(feedbackPkg, sumA);
    await storeA.confirmImport();
    await storeA.openProject(projectId);

    // 原有两条批注不应被重复
    const projectA = storeA.getSnapshot().project!;
    expect(projectA.annotations).toHaveLength(2);
  });

  it('脱敏包不能直接导回同 ID 的原项目（防止污染）', async () => {
    const { store: storeA, snapshotId } = await seedApprovedProject();
    const redactedPkg = await storeA.exportRedactedPackage(snapshotId);

    // 在同一机器（原项目已存在）尝试导入脱敏包应被拒绝
    const { summary } = await storeA.inspectPackageFile(
      new File([JSON.stringify(redactedPkg)], 'r.json', { type: 'application/json' }),
    );
    await expect(storeA.startImport(redactedPkg, summary)).rejects.toThrow(
      /同 ID/,
    );
  });
});

describe('脱敏往返的微秒精度', () => {
  it('超过 MAX_SAFE_INTEGER 的微秒时间在脱敏往返后不丢精度', async () => {
    const adapter = new MemoryStorageAdapter();
    const store = new ProjectStore(adapter);
    store._shutdownChannel();
    await store.init();
    await store.createProject({
      name: '长片',
      mediaKind: 'video',
      file: makeFile('a.mp4', 'video/mp4'),
    });
    const hugeStart = '9007199254740993'; // 2^53+1
    const hugeEnd = '9007199255740993';
    const annoId = await store.addAnnotation({
      startUs: hugeStart,
      endUs: hugeEnd,
      author: '精确测试',
      tags: [],
      note: '超长时长',
    });
    await store.flush();
    const snapshotId = await store.approveSnapshot({ name: 'snap', approver: 'q' });

    const pkg = (await store.exportRedactedPackage(snapshotId)) as RedactedReviewPackage;
    const ra = pkg.annotations.find((a) => a.id === annoId)!;
    expect(ra.startUs).toBe(hugeStart);
    expect(ra.endUs).toBe(hugeEnd);

    // 导入外部项目后精度不变
    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg)], 'r.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg, summary);
    await storeB.confirmImport();
    await storeB.openProject(pkg.project.id);
    const imported = storeB.getSnapshot().project!.annotations.find((a) => a.id === annoId)!;
    expect(imported.startUs).toBe(hugeStart);
    expect(imported.endUs).toBe(hugeEnd);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../storage/memory';
import { ProjectStore } from '../store/projectStore';
import { reduceSnapshotState } from '../store/reducer';
import { diffAnnotations } from '../store/version';

function makeFile(name: string, type: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type });
}

async function seedProject(): Promise<{
  store: ProjectStore;
  adapter: MemoryStorageAdapter;
  projectId: string;
  annotationId: string;
}> {
  const adapter = new MemoryStorageAdapter();
  const store = new ProjectStore(adapter);
  store._shutdownChannel();
  await store.init();
  const projectId = await store.createProject({
    name: '审批测试',
    mediaKind: 'video',
    file: makeFile('a.mp4', 'video/mp4'),
  });
  const annotationId = await store.addAnnotation({
    startUs: '1000000',
    endUs: '2000000',
    author: 'Alice',
    tags: ['穿帮'],
    note: '镜头抖动',
  });
  await store.flush();
  return { store, adapter, projectId, annotationId };
}

describe('审批快照与不可回写', () => {
  let store: ProjectStore;
  let annotationId: string;

  beforeEach(async () => {
    const seeded = await seedProject();
    store = seeded.store;
    annotationId = seeded.annotationId;
  });

  it('冻结审批快照后，快照内容不可变，后续修改形成新修订', async () => {
    // 审批当前状态
    await store.approveSnapshot({
      name: '一审',
      approver: '张主管',
      note: '通过',
    });

    const stateAfterApprove = store.getSnapshot();
    expect(stateAfterApprove.currentSnapshot).not.toBeNull();
    expect(stateAfterApprove.currentSnapshot!.name).toBe('一审');
    expect(stateAfterApprove.currentSnapshot!.approver).toBe('张主管');

    // 保存审批时的批注内容
    const snapshotAnno = stateAfterApprove.project!.annotations.find(
      (a) => a.id === annotationId,
    )!;
    const snapshotNote = snapshotAnno.note;

    // 审批后修改批注 -> 新事件追加，不回写快照
    await store.updateAnnotation(annotationId, { note: '修正后的备注' });

    const loaded = await (store as unknown as { adapter: MemoryStorageAdapter }).adapter.loadProject(
      stateAfterApprove.currentProjectId!,
    );
    const snapState = reduceSnapshotState(loaded.events, stateAfterApprove.currentSnapshot!.tipEventId);
    const snapAnno = snapState.annotations.find((a) => a.id === annotationId)!;
    // 快照中的备注仍是审批时的内容
    expect(snapAnno.note).toBe(snapshotNote);
    expect(snapAnno.note).toBe('镜头抖动');

    // 当前状态是新修订
    const currentAnno = store.getSnapshot().project!.annotations.find(
      (a) => a.id === annotationId,
    )!;
    expect(currentAnno.note).toBe('修正后的备注');
  });

  it('撤回审批后快照记录保留但标记为已撤回', async () => {
    const snapshotId = await store.approveSnapshot({
      name: '一审',
      approver: '张主管',
    });
    await store.withdrawSnapshot(snapshotId, '需要补充修改');

    const state = store.getSnapshot();
    const snap = state.snapshots.find((s) => s.snapshotId === snapshotId)!;
    expect(snap.withdrawn).toBe(true);
    expect(snap.withdrawnReason).toBe('需要补充修改');
    expect(state.currentSnapshot).toBeNull();
  });

  it('多次审批形成历史快照链，可追溯每个版本', async () => {
    await store.approveSnapshot({ name: '一审', approver: 'A' });
    await store.updateAnnotation(annotationId, { note: 'v2' });
    await store.approveSnapshot({ name: '二审', approver: 'B' });

    const state = store.getSnapshot();
    expect(state.snapshots).toHaveLength(2);
    expect(state.currentSnapshot!.name).toBe('二审');
    // 历史快照仍可访问
    expect(state.snapshots[0].name).toBe('一审');
  });
});

describe('版本比较（整数微秒定位）', () => {
  it('准确识别新增、删除和修改的批注，差异区间使用微秒', () => {
    const before = [
      {
        id: 'a',
        startUs: '1000000',
        endUs: '2000000',
        author: 'A',
        status: 'open' as const,
        tags: ['x'],
        note: '原备注',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'b',
        startUs: '3000000',
        endUs: '4000000',
        author: 'B',
        status: 'open' as const,
        tags: [],
        note: '将被删除',
        createdAt: 2,
        updatedAt: 2,
      },
    ];
    const after = [
      {
        id: 'a',
        startUs: '1000000',
        endUs: '2500000',
        author: 'A',
        status: 'resolved' as const,
        tags: ['x', 'y'],
        note: '修改后',
        createdAt: 1,
        updatedAt: 3,
      },
      {
        id: 'c',
        startUs: '5000000',
        endUs: '6000000',
        author: 'C',
        status: 'open' as const,
        tags: [],
        note: '新增',
        createdAt: 3,
        updatedAt: 3,
      },
    ];

    const diff = diffAnnotations(before, after, '快照', '当前');
    expect(diff.added).toHaveLength(1);
    expect(diff.added[0].id).toBe('c');
    expect(diff.removed).toHaveLength(1);
    expect(diff.removed[0].id).toBe('b');
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0].annotationId).toBe('a');
    expect(diff.modified[0].changedFields).toEqual(
      expect.arrayContaining(['endUs', 'status', 'tags', 'note']),
    );

    // 差异覆盖区间用微秒整数字符串
    expect(diff.affectedRangeStartUs).toBe('1000000');
    expect(diff.affectedRangeEndUs).toBe('6000000');
  });

  it('compareWithSnapshot 返回当前与快照的差异', async () => {
    const { store, annotationId } = await seedProject();
    const snapshotId = await store.approveSnapshot({
      name: '一审',
      approver: 'A',
    });
    await store.updateAnnotation(annotationId, { note: '新备注' });

    const diff = store.compareWithSnapshot(snapshotId);
    expect(diff).not.toBeNull();
    expect(diff!.modified).toHaveLength(1);
    expect(diff!.modified[0].annotationId).toBe(annotationId);
    expect(diff!.modified[0].after!.note).toBe('新备注');
    expect(diff!.modified[0].before!.note).toBe('镜头抖动');
    expect(store.getSnapshot().comparisonSnapshotId).toBe(snapshotId);

    store.clearComparison();
    expect(store.getSnapshot().versionDiff).toBeNull();
  });

  it('无差异时返回空结果', async () => {
    const { store } = await seedProject();
    const snapshotId = await store.approveSnapshot({ name: '一审', approver: 'A' });
    const diff = store.compareWithSnapshot(snapshotId);
    expect(diff).not.toBeNull();
    expect(diff!.added).toHaveLength(0);
    expect(diff!.removed).toHaveLength(0);
    expect(diff!.modified).toHaveLength(0);
  });
});

describe('旧版本审阅包的分支合并', () => {
  it('基于旧快照制作的包导入时识别共同祖先并标记为分支，不覆盖当前', async () => {
    // A 机：建立项目、审批、导出包 P1
    const adapterA = new MemoryStorageAdapter();
    const storeA = new ProjectStore(adapterA);
    storeA._shutdownChannel();
    await storeA.init();
    const projectId = await storeA.createProject({
      name: '分支测试',
      mediaKind: 'video',
      file: makeFile('a.mp4', 'video/mp4'),
    });
    const annoId = await storeA.addAnnotation({
      startUs: '1000000',
      endUs: '2000000',
      author: 'A',
      tags: [],
      note: '原始',
    });
    await storeA.approveSnapshot({ name: '一审', approver: '主管' });
    const pkg1 = await storeA.exportCurrentPackage();

    // B 机：导入 P1，修改批注，导出包 P2（基于旧快照）
    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary: summaryB } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg1)], 'p1.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg1, summaryB);
    await storeB.confirmImport();
    await storeB.openProject(projectId);
    await storeB.relinkMedia(makeFile('a.mp4', 'video/mp4'));
    await storeB.updateAnnotation(annoId, { note: 'B 机修改' });
    const pkg2 = await storeB.exportCurrentPackage();

    // A 机在导出 P1 后也做了本地修改
    await storeA.updateAnnotation(annoId, { note: 'A 机本地修改' });

    // A 机导入 P2：应识别为分支
    const { summary: summaryA } = await storeA.inspectPackageFile(
      new File([JSON.stringify(pkg2)], 'p2.json', { type: 'application/json' }),
    );
    await storeA.startImport(pkg2, summaryA);

    const session = storeA.getSnapshot().importSession!;
    expect(session.branchAnalysis).not.toBeNull();
    expect(session.branchAnalysis!.isBranch).toBe(true);
    expect(session.branchAnalysis!.commonAncestorEventId).not.toBeNull();
    // 共同祖先应对应一审快照
    expect(session.branchAnalysis!.commonAncestorSnapshotId).not.toBeNull();
    // 传入分支和本地分支都有差异
    expect(session.branchAnalysis!.incomingDiff).not.toBeNull();
    expect(session.branchAnalysis!.localDiff).not.toBeNull();

    // 确认合并（以分支方式，不覆盖）
    await storeA.confirmImport();
    const afterImport = storeA.getSnapshot();
    // 冲突应被检测到（同一批注并发修改）
    expect(afterImport.importSession?.status).toBe('conflicts');
    expect(afterImport.importSession?.conflicts.length).toBeGreaterThan(0);
  });

  it('快进合并（本地无新修改）不标记为分支', async () => {
    const adapterA = new MemoryStorageAdapter();
    const storeA = new ProjectStore(adapterA);
    storeA._shutdownChannel();
    await storeA.init();
    const projectId = await storeA.createProject({
      name: '快进测试',
      mediaKind: 'video',
      file: makeFile('a.mp4', 'video/mp4'),
    });
    await storeA.addAnnotation({
      startUs: '1000000',
      endUs: '2000000',
      author: 'A',
      tags: [],
      note: '原始',
    });
    const pkg1 = await storeA.exportCurrentPackage();

    // B 机导入并新增批注
    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg1)], 'p1.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg1, summary);
    await storeB.confirmImport();
    await storeB.openProject(projectId);
    await storeB.relinkMedia(makeFile('a.mp4', 'video/mp4'));
    await storeB.addAnnotation({
      startUs: '3000000',
      endUs: '4000000',
      author: 'B',
      tags: [],
      note: 'B 新增',
    });
    const pkg2 = await storeB.exportCurrentPackage();

    // A 机在 P1 后无修改，导入 P2 应快进
    const { summary: s2 } = await storeA.inspectPackageFile(
      new File([JSON.stringify(pkg2)], 'p2.json', { type: 'application/json' }),
    );
    await storeA.startImport(pkg2, s2);
    const session = storeA.getSnapshot().importSession!;
    expect(session.branchAnalysis).not.toBeNull();
    expect(session.branchAnalysis!.isBranch).toBe(false);
  });
});

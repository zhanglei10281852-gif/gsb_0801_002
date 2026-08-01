import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorageAdapter } from '../storage/memory';
import { QuotaExceededStorageError } from '../storage/errors';
import { ProjectStore } from '../store/projectStore';
import {
  canonicalJson,
  computeMediaFingerprint,
  PackageValidationError,
  parseAndVerifyPackage,
} from '../transport/package';
import type { FullReviewPackage, ReviewPackage } from '../types';

const MEDIA_BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]).buffer;

function makeMediaFile(name: string, type: string): File {
  return new File([MEDIA_BYTES], name, { type });
}

async function makeMachine(adapter: MemoryStorageAdapter): Promise<{
  store: ProjectStore;
  projectId: string;
  annotationId: string;
  pkg: FullReviewPackage;
}> {
  const store = new ProjectStore(adapter);
  store._shutdownChannel();
  await store.init();
  const projectId = await store.createProject({
    name: '交接样片',
    mediaKind: 'video',
    file: makeMediaFile('sample.mp4', 'video/mp4'),
  });
  const annotationId = await store.addAnnotation({
    startUs: '1500000',
    endUs: '2500000',
    author: 'Alice',
    tags: ['穿帮'],
    note: '此处镜头抖动',
  });
  await store.setPlaybackPosition('2000000');
  await store.flush();
  const pkg = await store.exportCurrentPackage();
  return { store, projectId, annotationId, pkg };
}

describe('审阅包格式与校验', () => {
  it('构建的包包含元数据、媒体指纹和完整事件，且不含媒体本体', async () => {
    const adapter = new MemoryStorageAdapter();
    const { pkg } = await makeMachine(adapter);
    expect(pkg.format).toBe('media-review-package');
    expect(pkg.packageId).toBeTruthy();
    expect(pkg.mediaFingerprint.algorithm).toBe('sha256');
    expect(pkg.mediaFingerprint.size).toBe(MEDIA_BYTES.byteLength);
    expect(pkg.mediaFingerprint.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(pkg.events.length).toBeGreaterThanOrEqual(3);
    expect((pkg as unknown as { media?: unknown }).media).toBeUndefined();
  });

  it('校验和正确，篡改任意字段都会导致校验失败', async () => {
    const adapter = new MemoryStorageAdapter();
    const { pkg } = await makeMachine(adapter);
    const text = JSON.stringify(pkg);
    const { pkg: parsed } = await parseAndVerifyPackage(text);
    expect(parsed.packageId).toBe(pkg.packageId);

    const tampered = { ...pkg, project: { ...pkg.project, name: '被篡改' } };
    await expect(parseAndVerifyPackage(JSON.stringify(tampered))).rejects.toBeInstanceOf(
      PackageValidationError,
    );

    const badChecksum = { ...pkg, checksum: '0'.repeat(64) };
    await expect(parseAndVerifyPackage(JSON.stringify(badChecksum))).rejects.toThrow(/校验和/);

    const broken = '{ not valid json';
    await expect(parseAndVerifyPackage(broken)).rejects.toThrow(/JSON/);
  });

  it('canonicalJson 对 key 顺序不敏感', () => {
    const a = canonicalJson({ b: 1, a: 2 });
    const b = canonicalJson({ a: 2, b: 1 });
    expect(a).toBe(b);
  });

  it('向后兼容 v1/v2 完整包（无 packageKind/谱系字段时自动补齐）', async () => {
    // 构造一个最小的 v1 风格载荷并计算校验和
    const v1Payload = {
      format: 'media-review-package',
      formatVersion: 1,
      packageId: 'legacy-pkg-1',
      source: {
        instanceId: 'win-old',
        exportedAt: Date.now(),
        appVersion: '0.9.0',
        projectName: '旧项目',
      },
      project: {
        id: 'proj-old',
        name: '旧项目',
        mediaKind: 'video',
        mediaName: 'old.mp4',
        durationUs: '1000000',
        mediaPersisted: false,
        createdAt: 1,
        updatedAt: 1,
      },
      mediaFingerprint: {
        algorithm: 'sha256',
        hash: 'a'.repeat(64),
        size: 10,
        name: 'old.mp4',
        type: 'video/mp4',
      },
      events: [],
    };
    const checksum = Array.from(
      new Uint8Array(
        await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(canonicalJson(v1Payload)),
        ),
      ),
    )
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');

    const { pkg, summary } = await parseAndVerifyPackage(
      JSON.stringify({ ...v1Payload, checksum }),
    );
    expect(pkg.packageKind).toBe('full');
    expect(pkg.formatVersion).toBe(3);
    expect(pkg.parentPackageId).toBeNull();
    expect(pkg.baseSnapshotId).toBeNull();
    expect((pkg as FullReviewPackage).derivedFromRedactedPackageId).toBeNull();
    expect(summary.eventCount).toBe(0);
    expect(summary.packageKind).toBe('full');
  });
});

describe('跨机器导入合并', () => {
  let adapterA: MemoryStorageAdapter;
  let adapterB: MemoryStorageAdapter;

  beforeEach(() => {
    adapterA = new MemoryStorageAdapter();
    adapterB = new MemoryStorageAdapter();
  });

  async function importToMachineB(pkg: ReviewPackage, open = true) {
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg)], 'pkg.mrpack.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg, summary);
    await storeB.confirmImport();
    const session = storeB.getSnapshot().importSession;
    if (open && session?.status === 'done') {
      await storeB.openProject(pkg.project.id);
    }
    return storeB;
  }

  it('新机器导入包后恢复项目、批注、播放位置，且微秒时间基准不变', async () => {
    const { pkg, annotationId } = await makeMachine(adapterA);
    const storeB = await importToMachineB(pkg);
    const state = storeB.getSnapshot();

    expect(state.project).not.toBeNull();
    expect(state.project!.meta.name).toBe('交接样片');
    expect(state.project!.annotations).toHaveLength(1);
    const anno = state.project!.annotations[0];
    expect(anno.id).toBe(annotationId);
    // 微秒时间基准保持十进制整数字符串
    expect(anno.startUs).toBe('1500000');
    expect(anno.endUs).toBe('2500000');
    expect(state.project!.playbackPositionUs).toBe('2000000');
  });

  it('稳定批注标识在导入后保持不变', async () => {
    const { pkg, annotationId } = await makeMachine(adapterA);
    const storeB = await importToMachineB(pkg);
    const ids = storeB.getSnapshot().project!.annotations.map((a) => a.id);
    expect(ids).toContain(annotationId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('同一个包重复导入是幂等的，不会复制事件或批注', async () => {
    const { pkg } = await makeMachine(adapterA);
    const storeB = await importToMachineB(pkg);
    const eventsAfterFirst = adapterB._peekEvents(pkg.project.id).length;

    // 再次导入同一个包
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg)], 'pkg.mrpack.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg, summary);
    const state = storeB.getSnapshot();
    expect(state.importSession?.status).toBe('done');

    const eventsAfterSecond = adapterB._peekEvents(pkg.project.id).length;
    expect(eventsAfterSecond).toBe(eventsAfterFirst);
    expect(storeB.getSnapshot().project!.annotations).toHaveLength(1);
  });

  it('两台机器各自修改同一条批注后合并会产生冲突，由用户处理', async () => {
    const { store: storeA, pkg, annotationId } = await makeMachine(adapterA);

    // B 先导入基线包
    const storeB = await importToMachineB(pkg);

    // A 和 B 在各自机器上并发修改同一条批注（都基于导入时的共同祖先）
    await storeA.updateAnnotation(annotationId, { note: 'A 机修正的备注' });
    await storeB.updateAnnotation(annotationId, { note: 'B 机修正的备注' });

    // A 导出新包，B 导入
    const pkg2 = await storeA.exportCurrentPackage();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg2)], 'pkg2.mrpack.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg2, summary);
    await storeB.confirmImport();

    const state = storeB.getSnapshot();
    expect(state.importSession?.status).toBe('conflicts');
    expect(state.importSession?.conflicts).toHaveLength(1);
    const conflict = state.importSession!.conflicts[0];
    expect(conflict.annotationId).toBe(annotationId);
    const notes = conflict.variants.map((v) => v.resultingAnnotation?.note);
    expect(notes).toContain('A 机修正的备注');
    expect(notes).toContain('B 机修正的备注');

    // 用户选择保留 A 的版本
    const kept = conflict.variants.find(
      (v) => v.resultingAnnotation?.note === 'A 机修正的备注',
    )!;
    await storeB.resolveConflict(annotationId, kept.eventId);
    await storeB.finishImportAfterConflicts();

    const finalState = storeB.getSnapshot();
    expect(finalState.project!.annotations.find((a) => a.id === annotationId)!.note).toBe(
      'A 机修正的备注',
    );
    expect(finalState.conflicts).toHaveLength(0);
  });

  it('两台机器各自新增不同批注时合并自动收敛，不产生冲突', async () => {
    const { store: storeA, pkg } = await makeMachine(adapterA);
    const storeB = await importToMachineB(pkg);

    await storeA.addAnnotation({
      startUs: '5000000',
      endUs: '6000000',
      author: 'A',
      tags: [],
      note: 'A 新增',
    });
    await storeB.addAnnotation({
      startUs: '7000000',
      endUs: '8000000',
      author: 'B',
      tags: [],
      note: 'B 新增',
    });

    const pkg2 = await storeA.exportCurrentPackage();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg2)], 'pkg2.mrpack.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg2, summary);
    await storeB.confirmImport();

    const state = storeB.getSnapshot();
    expect(state.importSession?.status).toBe('done');
    expect(state.project!.annotations).toHaveLength(3);
  });
});

describe('导入的断点续传与故障安全', () => {
  it('存储不足导致批次失败时不写入该批，已提交批次保留且可继续', async () => {
    const adapterA = new MemoryStorageAdapter();
    const { pkg } = await makeMachine(adapterA);

    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();

    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg)], 'pkg.mrpack.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg, summary);

    // 注入故障：写入第 1 条后失败（模拟配额不足），整个批次回滚
    adapterB.faults.failAfterEvents = 0;
    adapterB.faults.appendError = new QuotaExceededStorageError('模拟配额不足');
    await storeB.confirmImport();

    const session = storeB.getSnapshot().importSession!;
    expect(session.status).toBe('paused');
    expect(session.error).toMatch(/存储空间不足/);

    // 清除故障后继续，已提交的事件不重复写入
    adapterB.faults.failAfterEvents = undefined;
    adapterB.faults.appendError = undefined;
    await storeB.resumeImport();

    const finalSession = storeB.getSnapshot().importSession!;
    expect(['done', 'conflicts']).toContain(finalSession.status);
    // 包内所有事件都应存在
    const allEvents = adapterB._peekEvents(pkg.project.id);
    const pkgIds = new Set(pkg.events.map((e) => e.id));
    for (const ev of allEvents) {
      pkgIds.delete(ev.id);
    }
    // pkg 中的事件（含 project-created）都应已落盘
    expect(pkgIds.size).toBe(0);
  });

  it('损坏的包在写入前即被拒绝，不留下任何半成品', async () => {
    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();

    const broken = '{ "format": "media-review-package"';
    await expect(
      storeB.inspectPackageFile(new File([broken], 'bad.json', { type: 'application/json' })),
    ).rejects.toBeInstanceOf(PackageValidationError);

    // 没有创建任何项目或事件
    expect(storeB.getSnapshot().projectList).toHaveLength(0);
    expect(storeB.getSnapshot().importSession).toBeNull();
  });

  it('包内媒体指纹可校验用户提供的本地文件是否匹配', async () => {
    const adapterA = new MemoryStorageAdapter();
    const { pkg } = await makeMachine(adapterA);

    const adapterB = new MemoryStorageAdapter();
    const storeB = new ProjectStore(adapterB);
    storeB._shutdownChannel();
    await storeB.init();
    const { summary } = await storeB.inspectPackageFile(
      new File([JSON.stringify(pkg)], 'pkg.mrpack.json', { type: 'application/json' }),
    );
    await storeB.startImport(pkg, summary);

    // 错误文件
    const wrong = new File([new Uint8Array([9, 9, 9])], 'wrong.mp4', { type: 'video/mp4' });
    expect(await storeB.provideImportMedia(wrong)).toBe('mismatch');

    // 正确文件
    const right = makeMediaFile('sample.mp4', 'video/mp4');
    expect(await storeB.provideImportMedia(right)).toBe('match');
  });
});

describe('媒体指纹', () => {
  it('相同内容产生相同指纹，不同内容产生不同指纹', async () => {
    const a = await computeMediaFingerprint(new Blob([MEDIA_BYTES]), {
      name: 'a.mp4',
      type: 'video/mp4',
    });
    const b = await computeMediaFingerprint(new Blob([MEDIA_BYTES]), {
      name: 'b.mp4',
      type: 'video/mp4',
    });
    const c = await computeMediaFingerprint(new Blob([new Uint8Array([99])]), {
      name: 'c.mp4',
      type: 'video/mp4',
    });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(c.hash);
    expect(a.size).toBe(MEDIA_BYTES.byteLength);
  });
});

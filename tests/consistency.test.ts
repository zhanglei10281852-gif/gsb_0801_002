/**
 * 全局一致性回归（覆盖四轮形成的约定）：
 * 1. 存储边界：UI/会话/同步层不直接触碰 IndexedDB（静态扫描）
 * 2. 时间单位：所有 *Us 字段在任意记录中都是整数微秒字符串
 * 3. 标识：批注/审批 id 模式统一且唯一，op seq 从 1 连续
 * 4. 包格式：v2 往返一致，v1 兼容导入
 * 5. 恢复路径：WAL 恢复与导入游标互不干扰
 */

import { describe, expect, it } from 'vitest';
import { canonicalStringify, sha256HexOfText } from '../src/lib/hash';
import { isMicros } from '../src/lib/time';
import type { Annotation } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { MemoryBackend } from '../src/storage/memoryBackend';
import { exportProjectPackage, PackageImporter } from '../src/transfer/importer';
import { parseAndValidatePackage, serializePackage } from '../src/transfer/package';

const noop = () => undefined;
const machine = () => new StorageCore(new MemoryBackend());

function ann(projectId: string, id: string, note: string): Annotation {
  return {
    id,
    projectId,
    startUs: '1000000',
    endUs: '2500000',
    author: 'A',
    status: 'open',
    tags: [],
    note,
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
  };
}

/** 递归收集对象中所有以 Us 结尾的键值（时间字段统一约定）。 */
function collectTimeFields(value: unknown, path = '$', out: [string, unknown][] = []): [string, unknown][] {
  if (Array.isArray(value)) {
    value.forEach((v, i) => collectTimeFields(v, `${path}[${i}]`, out));
  } else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (/Us$/.test(k)) out.push([`${path}.${k}`, v]);
      collectTimeFields(v, `${path}.${k}`, out);
    }
  }
  return out;
}

async function busyProject(adapter: StorageCore) {
  const project = await adapter.createProject(
    { name: '一致性项目', mediaKind: 'video', mediaName: 'c.mp4', mediaSize: 1, durationUs: '60000000' },
    new Blob(['x']),
    'tab-A',
  );
  const pid = project.id;
  const id1 = await adapter.allocateAnnotationId(pid);
  await adapter.localMutate(pid, 'tab-A', 'annotation.put', ann(pid, id1, 'v1'), null);
  const id2 = await adapter.allocateAnnotationId(pid);
  await adapter.localMutate(pid, 'tab-A', 'annotation.put', ann(pid, id2, 'v2'), null);
  // 编辑 + 删除（墓碑）
  const snap = await adapter.loadProject(pid);
  await adapter.localMutate(
    pid,
    'tab-A',
    'annotation.put',
    { ...snap.annotations[0], note: 'v1 修改' },
    snap.annotations[0].rev,
  );
  await adapter.localMutate(pid, 'tab-A', 'annotation.delete', { id: id2 }, snap.annotations[1].rev);
  // 审批 + 撤回
  const ap = await adapter.createApproval(pid, 'tab-A', { label: '冻结', approver: '负责人', note: '' });
  await adapter.withdrawApproval(pid, 'tab-A', (ap.op.payload as { id: string }).id);
  // 播放位置
  await adapter.savePlayback({ projectId: pid, positionUs: '12345678', updatedAtUs: '1' });
  return { projectId: pid, annIds: [id1, id2] };
}

describe('全局一致性', () => {
  it('存储边界：UI/会话/同步层源码不直接引用 IndexedDB', () => {
    const sources = import.meta.glob(
      ['../src/components/*', '../src/state/*', '../src/sync/*', '../src/App.tsx', '../src/main.tsx'],
      { as: 'raw', eager: true },
    );
    const files = Object.entries(sources);
    expect(files.length).toBeGreaterThan(5);
    for (const [path, src] of files) {
      expect(src, path).not.toMatch(/indexedDB/);
      expect(src, path).not.toMatch(/idbBackend/i);
    }
  });

  it('时间单位：快照、导出数据、播放位置、导入游标中的 *Us 字段全为整数微秒字符串', async () => {
    const A = machine();
    const { projectId } = await busyProject(A);
    // 构造一个进行中的导入游标（另一项目，两条 op + 块大小 1 → 第一块后暂停）
    const B = machine();
    const other = await B.createProject(
      { name: '另一项目', mediaKind: 'audio', mediaName: 'o.wav', mediaSize: 1, durationUs: '5000000' },
      new Blob(['y']),
      'tab-B',
    );
    for (const note of ['x', 'y']) {
      const otherAnnId = await B.allocateAnnotationId(other.id);
      await B.localMutate(other.id, 'tab-B', 'annotation.put', ann(other.id, otherAnnId, note), null);
    }
    const pkg = await exportProjectPackage(other.id, B);
    const importer = new PackageImporter(A);
    await importer.run(
      await parseAndValidatePackage(serializePackage(pkg)),
      {
        onProgress: (p) => {
          if (p.stage === 'importing') importer.pause();
        },
      },
      1,
    );

    const snapshot = await A.loadProject(projectId);
    const exported = await A.exportProjectData(projectId);
    const imports = await A.listActiveImports();
    expect(imports.length).toBeGreaterThan(0);

    for (const [path, value] of collectTimeFields({ snapshot, exported, imports })) {
      expect(isMicros(value), `${path} = ${JSON.stringify(value)}`).toBe(true);
    }
  });

  it('标识：批注/审批 id 模式统一且唯一，op seq 从 1 连续', async () => {
    const A = machine();
    const { projectId } = await busyProject(A);
    const snapshot = await A.loadProject(projectId);
    const { ops } = await A.exportProjectData(projectId);

    const annIdPattern = /^ann_[0-9a-z]+_[a-z0-9]{4,}$/;
    for (const a of snapshot.annotations) expect(a.id).toMatch(annIdPattern);
    for (const ap of snapshot.approvals) expect(ap.id).toMatch(/^apr_[0-9a-z]+_[a-z0-9]{4}$/);
    // 当前生效的批注 id 唯一
    const liveIds = snapshot.annotations.map((a) => a.id);
    expect(new Set(liveIds).size).toBe(liveIds.length);

    // op 历史中的批注 id 全部合法（同一 id 的多次修订属于正常历史）
    for (const op of ops) {
      if (op.kind === 'annotation.put') {
        expect((op.payload as Annotation).id).toMatch(annIdPattern);
      }
    }
    expect(ops.map((o) => o.seq)).toEqual(ops.map((_, i) => i + 1));
    expect(ops.every((o) => typeof o.opId === 'string' && o.opId.length > 0)).toBe(true);
  });

  it('包格式：v2 往返一致，v1 包仍可校验导入', async () => {
    const A = machine();
    const { projectId } = await busyProject(A);
    const pkg = await exportProjectPackage(projectId, A);
    expect(pkg.version).toBe(2);

    // v2 往返
    const roundTripped = await parseAndValidatePackage(serializePackage(pkg));
    expect(roundTripped.checksum).toBe(pkg.checksum);

    // 构造 v1 兼容包（同内容、版本号置 1、重算校验和）
    const { checksum: _c, packageId: _p, ...body } = pkg;
    const v1Body = { ...body, version: 1 };
    const v1Checksum = await sha256HexOfText(canonicalStringify(v1Body));
    const v1Text = JSON.stringify({ ...v1Body, packageId: v1Checksum, checksum: v1Checksum });
    const parsed = await parseAndValidatePackage(v1Text);
    expect(parsed.version).toBe(1);

    const C = machine();
    const final = await new PackageImporter(C).run(parsed, { onProgress: noop });
    expect(final.stage).toBe('done');
    expect((await C.loadProject(projectId)).annotations).toHaveLength(1);
  });

  it('恢复路径：WAL pending op 与导入游标互不干扰', async () => {
    const A = machine();
    const { projectId } = await busyProject(A);
    // 项目 A：留一条 pending op 不应用（模拟崩溃）
    const annId = await A.allocateAnnotationId(projectId);
    await A.appendOp(projectId, 'tab-A', 'annotation.put', ann(projectId, annId, '崩溃前写入'), null);
    // 项目 B（同库另一项目）：导入中途暂停，游标在位
    const B = machine();
    const other = await B.createProject(
      { name: '恢复路径项目', mediaKind: 'video', mediaName: 'r.mp4', mediaSize: 1, durationUs: '5000000' },
      new Blob(['y']),
      'tab-B',
    );
    const otherId = await B.allocateAnnotationId(other.id);
    await B.localMutate(other.id, 'tab-B', 'annotation.put', ann(other.id, otherId, 'x'), null);
    const otherId2 = await B.allocateAnnotationId(other.id);
    await B.localMutate(other.id, 'tab-B', 'annotation.put', ann(other.id, otherId2, 'y'), null);
    const pkg = await exportProjectPackage(other.id, B);
    const parsed = await parseAndValidatePackage(serializePackage(pkg));
    const importer = new PackageImporter(A);
    await importer.run(
      parsed,
      {
        onProgress: (p) => {
          if (p.stage === 'importing') importer.pause();
        },
      },
      1,
    );
    expect((await A.getImportRecord(parsed.packageId))?.status).toBe('in-progress');

    // 重开：项目 A 的 pending op 被重放；导入游标原样保留，可继续
    const snapA = await A.loadProject(projectId);
    expect(snapA.annotations.some((a) => a.note === '崩溃前写入')).toBe(true);
    const cursor = await A.getImportRecord(parsed.packageId);
    expect(cursor?.status).toBe('in-progress');
    const resumed = await new PackageImporter(A).run(parsed, { onProgress: noop });
    expect(resumed.stage).toBe('done');
    // 两个项目的 op 序列各自独立连续
    const opsA = await A.appliedOpsSince(projectId, 0);
    const opsOther = await A.appliedOpsSince(other.id, 0);
    expect(opsA.map((o) => o.seq)).toEqual(opsA.map((_, i) => i + 1));
    expect(opsOther.map((o) => o.seq)).toEqual(opsOther.map((_, i) => i + 1));
  });
});

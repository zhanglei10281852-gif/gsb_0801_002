/**
 * 审阅包测试：离线交接的导出/校验/导入。
 * - 往返一致（整数微秒、稳定批注 id、媒体指纹）
 * - 重复导入幂等；坏包零写入
 * - 分块导入可暂停继续；失败块整体回滚
 * - 跨机并发编辑 → 显式冲突，双方版本完整保留
 */

import { describe, expect, it } from 'vitest';
import type { Annotation } from '../src/lib/types';
import { StorageCore } from '../src/storage/core';
import { MemoryBackend } from '../src/storage/memoryBackend';
import { exportProjectPackage, PackageImporter, type ImportProgress } from '../src/transfer/importer';
import { parseAndValidatePackage, serializePackage, type ReviewPackage } from '../src/transfer/package';

const noop = () => undefined;

function ann(projectId: string, id: string, note: string, over: Partial<Annotation> = {}): Annotation {
  return {
    id,
    projectId,
    startUs: '1000000',
    endUs: '2500000',
    author: '张三',
    status: 'open',
    tags: ['外勤'],
    note,
    rev: 0,
    updatedAtUs: '0',
    deleted: false,
    ...over,
  };
}

function machine() {
  const backend = new MemoryBackend();
  return { backend, adapter: new StorageCore(backend) };
}

async function seedProject(
  adapter: StorageCore,
  tabId: string,
  notes: string[],
): Promise<{ projectId: string; annIds: string[] }> {
  const project = await adapter.createProject(
    { name: '交接项目', mediaKind: 'video', mediaName: 'scene.mp4', mediaSize: 11, durationUs: '90000000' },
    new Blob(['media-bytes']),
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

async function roundTrip(pkg: ReviewPackage): Promise<string> {
  return serializePackage(pkg);
}

describe('审阅包：导出与导入', () => {
  it('往返一致：微秒时间、批注 id、媒体指纹、操作记录全部保留；媒体本体不入包', async () => {
    const A = machine();
    const B = machine();
    const { projectId, annIds } = await seedProject(A.adapter, 'tab-A', ['v1', 'v2', 'v3']);

    const pkg = await exportProjectPackage(projectId, A.adapter);
    expect(pkg.ops).toHaveLength(3);
    expect(pkg.media.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(serializePackage(pkg)).not.toContain('media-bytes'); // 媒体本体不在包里

    const parsed = await parseAndValidatePackage(await roundTrip(pkg));
    const final = await new PackageImporter(B.adapter).run(parsed, { onProgress: noop });
    expect(final.stage).toBe('done');
    expect(final.conflicts).toBe(0);

    const snap = await B.adapter.loadProject(projectId);
    expect(snap.project.id).toBe(projectId);
    expect(snap.project.mediaSha256).toBe(pkg.media.sha256);
    expect(snap.project.originMachineId).toBe(pkg.origin.machineId);
    expect(snap.annotations).toHaveLength(3);
    // 时间基准仍是十进制整数微秒字符串，且逐字节一致
    expect(snap.annotations[0].startUs).toBe('1000000');
    expect(snap.annotations[0].endUs).toBe('2500000');
    expect(snap.annotations.map((a) => a.id).sort()).toEqual([...annIds].sort());
    // 媒体本体不随包迁移
    await expect(B.adapter.getMediaBlob(projectId)).rejects.toThrow(/媒体数据不存在/);
  });

  it('同一包重复导入幂等：批注与操作记录不翻倍', async () => {
    const A = machine();
    const B = machine();
    const { projectId } = await seedProject(A.adapter, 'tab-A', ['v1', 'v2']);
    const parsed = await parseAndValidatePackage(serializePackage(await exportProjectPackage(projectId, A.adapter)));

    const importer = new PackageImporter(B.adapter);
    await importer.run(parsed, { onProgress: noop });
    const again = await importer.run(parsed, { onProgress: noop });
    expect(again.stage).toBe('done');

    const snap = await B.adapter.loadProject(projectId);
    expect(snap.annotations).toHaveLength(2);
    const ops = await B.adapter.appliedOpsSince(projectId, 0);
    expect(ops).toHaveLength(2);
    expect(await B.adapter.listActiveImports()).toHaveLength(0);
  });

  it('坏包零写入：内容被篡改或校验和损坏都拒绝导入', async () => {
    const A = machine();
    const B = machine();
    const { projectId } = await seedProject(A.adapter, 'tab-A', ['v1']);
    const text = serializePackage(await exportProjectPackage(projectId, A.adapter));

    // 篡改内容
    await expect(parseAndValidatePackage(text.replace('v1', 'XX'))).rejects.toThrow(/校验和/);
    // 篡改校验和本身
    const pkg = JSON.parse(text) as ReviewPackage;
    pkg.checksum = '0'.repeat(64);
    await expect(parseAndValidatePackage(JSON.stringify(pkg))).rejects.toThrow(/校验和/);
    // 截断文件
    await expect(parseAndValidatePackage(text.slice(0, 40))).rejects.toThrow();

    expect(await B.adapter.listProjects()).toHaveLength(0); // 零写入
    expect(await B.adapter.listActiveImports()).toHaveLength(0);
  });

  it('大项目分块导入：可暂停，重新选择同一文件从游标继续', async () => {
    const A = machine();
    const B = machine();
    const { projectId } = await seedProject(A.adapter, 'tab-A', ['n1', 'n2', 'n3', 'n4', 'n5']);
    const parsed = await parseAndValidatePackage(
      serializePackage(await exportProjectPackage(projectId, A.adapter)),
    );

    const importer = new PackageImporter(B.adapter);
    const first = await importer.run(
      parsed,
      {
        onProgress: (p: ImportProgress) => {
          if (p.stage === 'importing') importer.pause(); // 第一块完成后暂停
        },
      },
      2,
    );
    expect(first.stage).toBe('ready');
    const cursor = await B.adapter.getImportRecord(parsed.packageId);
    expect(cursor?.nextIndex).toBe(2); // 游标停在块边界

    // 模拟用户稍后重新选择同一文件：全新 importer，从游标继续
    const resumed = await new PackageImporter(B.adapter).run(parsed, { onProgress: noop }, 2);
    expect(resumed.stage).toBe('done');
    const snap = await B.adapter.loadProject(projectId);
    expect(snap.annotations).toHaveLength(5);
    const ops = await B.adapter.appliedOpsSince(projectId, 0);
    expect(ops).toHaveLength(5); // 没有因续传产生重复 op
  });

  it('导入中途失败（如空间不足）：当前块整体回滚，修复后继续到完整', async () => {
    const A = machine();
    const B = machine();
    const { projectId } = await seedProject(A.adapter, 'tab-A', ['n1', 'n2', 'n3']);
    const parsed = await parseAndValidatePackage(
      serializePackage(await exportProjectPackage(projectId, A.adapter)),
    );

    await B.adapter.prepareImport(parsed); // 先建游标
    B.backend.failNextCommit = () => new Error('QuotaExceededError'); // 第一块应用时失败
    const failed = await new PackageImporter(B.adapter).run(parsed, { onProgress: noop }, 2);
    expect(failed.stage).toBe('error');

    // 回滚验证：游标没动、一条 op 都没写入
    expect((await B.adapter.getImportRecord(parsed.packageId))?.nextIndex).toBe(0);
    expect(await B.adapter.appliedOpsSince(projectId, 0)).toHaveLength(0);

    const retried = await new PackageImporter(B.adapter).run(parsed, { onProgress: noop }, 2);
    expect(retried.stage).toBe('done');
    expect((await B.adapter.loadProject(projectId)).annotations).toHaveLength(3);
  });

  it('跨机并发编辑同一条批注：导入产生显式冲突，双方版本完整保留，处理后收敛', async () => {
    const A = machine();
    const B = machine();
    const { projectId, annIds } = await seedProject(A.adapter, 'tab-A', ['原始']);
    const pkgText = serializePackage(await exportProjectPackage(projectId, A.adapter));
    await new PackageImporter(B.adapter).run(await parseAndValidatePackage(pkgText), {
      onProgress: noop,
    });

    // 两台机器各自基于同一版本修改同一条批注
    const snapA = await A.adapter.loadProject(projectId);
    await A.adapter.localMutate(
      projectId,
      'tab-A',
      'annotation.put',
      { ...snapA.annotations[0], note: 'A 组的修改' },
      snapA.annotations[0].rev,
    );
    const snapB = await B.adapter.loadProject(projectId);
    await B.adapter.localMutate(
      projectId,
      'tab-B',
      'annotation.put',
      { ...snapB.annotations[0], note: 'B 组的修改' },
      snapB.annotations[0].rev,
    );

    // B 导出 → A 导入：不能静默覆盖 A 的修改
    const pkgB = await exportProjectPackage(projectId, B.adapter);
    const final = await new PackageImporter(A.adapter).run(
      await parseAndValidatePackage(serializePackage(pkgB)),
      { onProgress: noop },
    );
    expect(final.stage).toBe('done');
    expect(final.conflicts).toBe(1);

    const afterA = await A.adapter.loadProject(projectId);
    expect(afterA.annotations[0].note).toBe('A 组的修改'); // 本地版本未被吞
    expect(afterA.conflicts).toHaveLength(1);
    expect(afterA.conflicts[0].incoming.note).toBe('B 组的修改'); // 对方版本完整可见
    expect(afterA.conflicts[0].incomingTabId).toBe('tab-B'); // 来源可追溯

    // 人工处理后双方收敛
    await A.adapter.resolveConflict(afterA.conflicts[0].id, 'tab-A', { choice: 'incoming' });
    const resolved = await A.adapter.loadProject(projectId);
    expect(resolved.annotations[0].note).toBe('B 组的修改');
    expect(resolved.annotations[0].id).toBe(annIds[0]); // 稳定标识不变
    expect(resolved.conflicts).toHaveLength(0);
  });

  it('导入后新分配的批注 id 不与包内历史 id 冲突', async () => {
    const A = machine();
    const B = machine();
    const { projectId, annIds } = await seedProject(A.adapter, 'tab-A', ['v1', 'v2']);
    await new PackageImporter(B.adapter).run(
      await parseAndValidatePackage(serializePackage(await exportProjectPackage(projectId, A.adapter))),
      { onProgress: noop },
    );
    const newId = await B.adapter.allocateAnnotationId(projectId);
    expect(annIds).not.toContain(newId);
  });
});

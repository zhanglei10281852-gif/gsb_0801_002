/**
 * 导入编排：校验 → 准备（建项目+游标）→ 分块应用 → 完成。
 * - 大项目可分块导入，块间可暂停；中断后重新选择同一包文件即从游标继续。
 * - 每个块是单个事务：中途失败（如空间不足）整块回滚，游标不动，不留半成品。
 * - 同一包重复导入幂等（游标短路 + opId 去重）。
 */

import { sha256HexOfBlob } from '../lib/hash';
import { wallClockNowUs } from '../lib/time';
import type { ImportRecord } from '../lib/types';
import type { StorageAdapter } from '../storage/adapter';
import { parseAndValidatePackage, sealPackage, type ReviewPackage } from './package';

export interface ImportProgress {
  stage: 'validating' | 'ready' | 'importing' | 'done' | 'error';
  record: ImportRecord | null;
  doneOps: number;
  totalOps: number;
  conflicts: number;
  error: string | null;
}

export interface ImportCallbacks {
  onProgress(progress: ImportProgress): void;
}

export class PackageImporter {
  private paused = false;

  constructor(private readonly adapter: StorageAdapter) {}

  pause(): void {
    this.paused = true;
  }

  /** 校验并返回包信息（不落任何数据）。 */
  async inspect(text: string): Promise<ReviewPackage> {
    return parseAndValidatePackage(text);
  }

  /**
   * 执行导入。返回最终进度；中途 pause() 后在 'ready' 阶段停止，
   * 再次调用 run（同一实例或新实例 + 同一文件）即从游标继续。
   */
  async run(
    pkg: ReviewPackage,
    callbacks: ImportCallbacks,
    chunkSize = 100,
  ): Promise<ImportProgress> {
    this.paused = false;
    const report = (p: ImportProgress): ImportProgress => {
      callbacks.onProgress(p);
      return p;
    };
    try {
      const record = await this.adapter.prepareImport(pkg);
      let doneOps = record.nextIndex;
      let conflicts = record.conflicts;
      report({
        stage: 'ready',
        record,
        doneOps,
        totalOps: record.totalOps,
        conflicts,
        error: null,
      });

      while (doneOps < pkg.ops.length) {
        if (this.paused) {
          const current = await this.adapter.getImportRecord(pkg.packageId);
          return report({
            stage: 'ready',
            record: current,
            doneOps,
            totalOps: record.totalOps,
            conflicts,
            error: null,
          });
        }
        const chunk = pkg.ops.slice(doneOps, doneOps + chunkSize);
        // 空间不足等错误会向上抛出；块已整体回滚，游标保持不动。
        const produced = await this.adapter.applyImportChunk(
          pkg.packageId,
          chunk,
          doneOps + chunk.length,
        );
        conflicts += produced.length;
        doneOps += chunk.length;
        report({
          stage: 'importing',
          record: null,
          doneOps,
          totalOps: record.totalOps,
          conflicts,
          error: null,
        });
        // 让出主线程，保持界面可响应。
        await new Promise((r) => setTimeout(r, 0));
      }

      await this.adapter.finishImport(pkg.packageId);
      return report({
        stage: 'done',
        record: null,
        doneOps,
        totalOps: record.totalOps,
        conflicts,
        error: null,
      });
    } catch (err) {
      return report({
        stage: 'error',
        record: await this.adapter.getImportRecord(pkg.packageId).catch(() => null),
        doneOps: 0,
        totalOps: pkg.ops.length,
        conflicts: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 导出：聚合持久化数据 → 计算媒体指纹 → 封包（脱敏派生项目自动携带来源块）。 */
export async function exportProjectPackage(projectId: string, adapter: StorageAdapter) {
  const data = await adapter.exportProjectData(projectId);
  const sha256 = data.mediaBlob ? await sha256HexOfBlob(data.mediaBlob) : null;
  return sealPackage({
    project: { ...data.project, mediaSha256: sha256 ?? data.project.mediaSha256 },
    media: {
      name: data.project.mediaName,
      size: data.project.mediaSize,
      kind: data.project.mediaKind,
      durationUs: data.project.durationUs,
      sha256,
    },
    ops: data.ops,
    machineId: data.machineId,
    exportedAtUs: wallClockNowUs(),
    // 外部机器送回反馈时，来源关系随包带回，便于内部验证谱系。
    ...(data.project.sanitizedFrom ? { sanitized: data.project.sanitizedFrom } : {}),
  });
}

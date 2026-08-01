import type { ReviewPackage } from '../model/reviewPackage';
import type { Operation } from '../model/operations';
import type {
  BatchImportResult,
  StorageAdapter
} from './storage/StorageAdapter';
import { reduceOperations } from '../state/projectReducer';

export type ImportPhase =
  | 'idle'
  | 'validating'
  | 'ready'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface ImportProgress {
  phase: ImportPhase;
  applied: number;
  total: number;
  skipped: number;
  message?: string;
  error?: string;
}

export interface ImportResult {
  result: BatchImportResult;
  packageId: string;
  projectId: string;
  conflicts: ReturnType<typeof reduceOperations>['conflicts'];
}

export interface ImportController {
  readonly id: string;
  readonly phase: ImportPhase;
  start(): Promise<ImportResult>;
  pause(): void;
  resume(): Promise<ImportResult>;
  abort(): void;
  subscribe(listener: (progress: ImportProgress) => void): () => void;
}

export class ImportControllerImpl implements ImportController {
  readonly id: string;
  phase: ImportPhase = 'ready';
  private progress: ImportProgress;
  private continueRequested = true;
  private aborted = false;
  private listeners = new Set<(progress: ImportProgress) => void>();

  constructor(
    private readonly storage: StorageAdapter,
    private readonly reviewPackage: ReviewPackage,
    private readonly targetProjectId: string,
    private readonly existingOperationIds: Set<string>
  ) {
    this.id = reviewPackage.manifest.packageId;
    this.progress = {
      phase: 'ready',
      applied: 0,
      total: reviewPackage.operations.length,
      skipped: reviewPackage.operations.filter((op) => existingOperationIds.has(op.id)).length
    };
  }

  subscribe(listener: (progress: ImportProgress) => void): () => void {
    this.listeners.add(listener);
    listener(this.progress);
    return () => this.listeners.delete(listener);
  }

  pause(): void {
    if (this.phase === 'running') {
      this.continueRequested = false;
      this.phase = 'paused';
      this.update({ phase: 'paused', message: '导入已暂停，可稍后继续' });
    }
  }

  abort(): void {
    this.aborted = true;
    this.continueRequested = false;
    if (this.phase === 'running' || this.phase === 'paused') {
      this.phase = 'aborted';
      this.update({ phase: 'aborted', error: '导入已取消' });
    }
  }

  async start(): Promise<ImportResult> {
    return this.run();
  }

  async resume(): Promise<ImportResult> {
    if (this.phase !== 'paused') {
      throw new Error(`当前状态不可继续：${this.phase}`);
    }
    this.continueRequested = true;
    this.phase = 'running';
    this.update({ phase: 'running', message: undefined });
    return this.run();
  }

  private async run(): Promise<ImportResult> {
    this.phase = 'running';
    this.update({ phase: 'running', message: '正在写入操作记录…' });

    try {
      const result = await this.storage.importOperations(
        this.targetProjectId,
        this.reviewPackage.operations,
        (applied, total) => {
          this.update({
            phase: this.phase,
            applied,
            total,
            message: `已导入 ${applied} / ${total} 条新操作`
          });
        },
        () => {
          if (this.aborted) return false;
          return this.continueRequested;
        }
      );

      this.phase = 'completed';
      this.update({
        phase: 'completed',
        applied: result.imported,
        total: result.total,
        skipped: result.skipped,
        message: `导入完成：新增 ${result.imported} 条，已存在 ${result.skipped} 条`
      });

      const allOperations = await this.storage.getOperations(this.targetProjectId);
      const merged = reduceOperations(allOperations);

      return {
        result,
        packageId: this.reviewPackage.manifest.packageId,
        projectId: this.targetProjectId,
        conflicts: merged.conflicts
      };
    } catch (error) {
      if ((error as Error).name === 'ImportPaused') {
        this.phase = 'paused';
        this.update({
          phase: 'paused',
          message: '导入已暂停，已成功提交的操作保持不变，可继续导入剩余部分'
        });
        throw error;
      }
      if (this.aborted) {
        this.phase = 'aborted';
        this.update({ phase: 'aborted', error: '导入已取消' });
        throw error;
      }
      this.phase = 'failed';
      const message = error instanceof Error ? error.message : String(error);
      this.update({ phase: 'failed', error: message });
      throw error;
    }
  }

  private update(patch: Partial<ImportProgress>): void {
    this.progress = { ...this.progress, ...patch };
    this.listeners.forEach((listener) => listener(this.progress));
  }
}

export interface PreviewInput {
  reviewPackage: ReviewPackage;
  existingProjectId?: string | null;
  storage: StorageAdapter;
}

export async function prepareImport(input: PreviewInput): Promise<{
  targetProjectId: string;
  newOperations: Operation[];
  existingOperations: Operation[];
  targetExists: boolean;
}> {
  const packageProjectId = input.reviewPackage.manifest.project.id;
  const targetProjectId = input.existingProjectId ?? packageProjectId;
  const existing = await input.storage.getOperations(targetProjectId);
  const existingIds = new Set(existing.map((op) => op.id));
  const newOperations = input.reviewPackage.operations.filter((op) => !existingIds.has(op.id));
  const targetExists = (await input.storage.getProject(targetProjectId)) !== null;
  return {
    targetProjectId,
    newOperations,
    existingOperations: existing,
    targetExists
  };
}

import type {
  RedactedPackageSource,
  ReviewPackage,
} from "../model/reviewPackage";
import type { Operation } from "../model/operations";
import type {
  BatchImportResult,
  StorageAdapter,
} from "./storage/StorageAdapter";
import { reduceOperations } from "../state/projectReducer";
import { normalizeIncomingOperations } from "./externalPackageService";

export type ImportPhase =
  | "idle"
  | "validating"
  | "ready"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "aborted";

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
  conflicts: ReturnType<typeof reduceOperations>["conflicts"];
  normalizedCount: number;
  skippedRedactedReferenceCount: number;
  reparentedExternalCount: number;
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
  phase: ImportPhase = "ready";
  private progress: ImportProgress;
  private continueRequested = true;
  private aborted = false;
  private listeners = new Set<(progress: ImportProgress) => void>();

  private operationsToImport: Operation[];
  private normalizedReferenceSkippedCount: number;
  private normalizedReparentedCount: number;
  private packageOperationCount: number;

  constructor(
    private readonly storage: StorageAdapter,
    private readonly reviewPackage: ReviewPackage,
    private readonly targetProjectId: string,
    private readonly existingOperationIds: Set<string>,
    existingOperations: Operation[] = [],
  ) {
    this.id = reviewPackage.manifest.packageId;
    this.packageOperationCount = reviewPackage.operations.length;
    const source: RedactedPackageSource | undefined =
      reviewPackage.manifest.redactedFrom;
    const normalized = normalizeIncomingOperations(
      reviewPackage.operations,
      existingOperations,
      source,
    );
    this.operationsToImport = normalized.operations;
    this.normalizedReferenceSkippedCount =
      normalized.skippedRedactedReferenceIds.size;
    this.normalizedReparentedCount = normalized.reparentedExternalCount;
    const alreadyExistingCount = this.operationsToImport.filter((op) =>
      existingOperationIds.has(op.id),
    ).length;
    this.progress = {
      phase: "ready",
      applied: 0,
      total: this.operationsToImport.length - alreadyExistingCount,
      skipped:
        normalized.skippedRedactedReferenceIds.size + alreadyExistingCount,
    };
  }

  subscribe(listener: (progress: ImportProgress) => void): () => void {
    this.listeners.add(listener);
    listener(this.progress);
    return () => this.listeners.delete(listener);
  }

  pause(): void {
    if (this.phase === "running") {
      this.continueRequested = false;
      this.phase = "paused";
      this.update({ phase: "paused", message: "导入已暂停，可稍后继续" });
    }
  }

  abort(): void {
    this.aborted = true;
    this.continueRequested = false;
    if (this.phase === "running" || this.phase === "paused") {
      this.phase = "aborted";
      this.update({ phase: "aborted", error: "导入已取消" });
    }
  }

  async start(): Promise<ImportResult> {
    return this.run();
  }

  async resume(): Promise<ImportResult> {
    if (this.phase !== "paused") {
      throw new Error(`当前状态不可继续：${this.phase}`);
    }
    this.continueRequested = true;
    this.phase = "running";
    this.update({ phase: "running", message: undefined });
    return this.run();
  }

  private async run(): Promise<ImportResult> {
    this.phase = "running";
    this.update({ phase: "running", message: "正在写入操作记录…" });

    try {
      const pending = this.operationsToImport.filter(
        (op) => !this.existingOperationIds.has(op.id),
      );
      const alreadyExistingInStorage =
        this.operationsToImport.length - pending.length;

      this.update({
        phase: "running",
        total: pending.length,
        skipped:
          this.normalizedReferenceSkippedCount + alreadyExistingInStorage,
      });

      const storageResult = await this.storage.importOperations(
        this.targetProjectId,
        pending,
        (applied, total) => {
          this.update({
            phase: this.phase,
            applied,
            total,
            message: `已导入 ${applied} / ${total} 条新操作`,
          });
        },
        () => {
          if (this.aborted) return false;
          return this.continueRequested;
        },
      );

      const totalSkipped =
        this.normalizedReferenceSkippedCount +
        alreadyExistingInStorage +
        storageResult.skipped;
      const result: BatchImportResult = {
        imported: storageResult.imported,
        skipped: totalSkipped,
        projectId: storageResult.projectId,
        headIds: storageResult.headIds,
        total: this.packageOperationCount,
      };

      this.phase = "completed";
      this.update({
        phase: "completed",
        applied: result.imported,
        total: result.total,
        skipped: totalSkipped,
        message: `导入完成：新增 ${result.imported} 条，跳过 ${totalSkipped} 条`,
      });

      const allOperations = await this.storage.getOperations(
        this.targetProjectId,
      );
      const merged = reduceOperations(allOperations);

      return {
        result,
        packageId: this.reviewPackage.manifest.packageId,
        projectId: this.targetProjectId,
        conflicts: merged.conflicts,
        normalizedCount: this.operationsToImport.length,
        skippedRedactedReferenceCount: this.normalizedReferenceSkippedCount,
        reparentedExternalCount: this.normalizedReparentedCount,
      };
    } catch (error) {
      if ((error as Error).name === "ImportPaused") {
        this.phase = "paused";
        this.update({
          phase: "paused",
          message: "导入已暂停，已成功提交的操作保持不变，可继续导入剩余部分",
        });
        throw error;
      }
      if (this.aborted) {
        this.phase = "aborted";
        this.update({ phase: "aborted", error: "导入已取消" });
        throw error;
      }
      this.phase = "failed";
      const message = error instanceof Error ? error.message : String(error);
      this.update({ phase: "failed", error: message });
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
  const newOperations = input.reviewPackage.operations.filter(
    (op) => !existingIds.has(op.id),
  );
  const targetExists =
    (await input.storage.getProject(targetProjectId)) !== null;
  return {
    targetProjectId,
    newOperations,
    existingOperations: existing,
    targetExists,
  };
}

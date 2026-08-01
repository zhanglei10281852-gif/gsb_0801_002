import type { Operation } from "../../model/operations";
import type {
  BatchImportResult,
  ProjectRecord,
  StoredMedia,
  StorageAdapter,
  StorageEvent,
} from "./StorageAdapter";

function createId(): string {
  if (globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return `memory-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export class MemoryStorageAdapter implements StorageAdapter {
  private operations = new Map<string, Operation[]>();
  private projectRecords = new Map<string, ProjectRecord>();
  private media = new Map<string, StoredMedia>();
  private listeners = new Set<(event: StorageEvent) => void>();
  private clientId = createId();
  private clientLabel = "当前窗口";
  private initialized = false;

  async init(): Promise<void> {
    this.initialized = true;
  }

  async getClientId(): Promise<string> {
    return this.clientId;
  }

  async setClientLabel(label: string): Promise<void> {
    this.clientLabel = label;
  }

  async getClientLabel(): Promise<string> {
    return this.clientLabel;
  }

  async listProjects(): Promise<ProjectRecord[]> {
    return Array.from(this.projectRecords.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  async getProject(projectId: string): Promise<ProjectRecord | null> {
    return this.projectRecords.get(projectId) ?? null;
  }

  async getOperations(projectId: string): Promise<Operation[]> {
    return [...(this.operations.get(projectId) ?? [])];
  }

  async appendOperation(
    operation: Operation,
    headIds: string[],
  ): Promise<void> {
    if (!this.initialized) throw new Error("存储尚未初始化");
    const list = this.operations.get(operation.projectId) ?? [];
    if (list.some((item) => item.id === operation.id)) return;
    list.push(operation);
    this.operations.set(operation.projectId, list);
    const existing = this.projectRecords.get(operation.projectId);
    const updatedAt = operation.wallTime;
    const nextRecord: ProjectRecord =
      operation.type === "project.create"
        ? {
            info: {
              ...operation.project,
              updatedAt,
              ...(operation.timelineDuration
                ? { timelineDuration: operation.timelineDuration }
                : {}),
            },
            headIds,
            operationCount: list.length,
            updatedAt,
          }
        : {
            info: existing
              ? {
                  ...existing.info,
                  name:
                    operation.type === "project.rename"
                      ? operation.name
                      : existing.info.name,
                  updatedAt,
                }
              : (() => {
                  throw new Error(`项目不存在: ${operation.projectId}`);
                })(),
            headIds,
            operationCount: list.length,
            updatedAt,
          };
    this.projectRecords.set(operation.projectId, nextRecord);
    this.emit({ type: "operation", projectId: operation.projectId, operation });
  }

  async importOperations(
    projectId: string,
    operations: Operation[],
    onProgress?: (applied: number, total: number) => void,
    shouldContinue?: () => boolean,
  ): Promise<BatchImportResult> {
    if (!this.initialized) throw new Error("存储尚未初始化");
    const sorted = [...operations].sort((a, b) => {
      if (a.lamport !== b.lamport) return a.lamport - b.lamport;
      if (a.clientId !== b.clientId)
        return a.clientId.localeCompare(b.clientId);
      return a.id.localeCompare(b.id);
    });
    const list = this.operations.get(projectId) ?? [];
    const existingIds = new Set(list.map((op) => op.id));
    const newOperations = sorted.filter((op) => !existingIds.has(op.id));

    const existing = this.projectRecords.get(projectId);
    if (!existing && !sorted.some((op) => op.type === "project.create")) {
      throw new Error("导入包不包含项目创建操作，且本地不存在该项目");
    }

    let applied = 0;
    const snapshotList = [...list];
    let projectInfo = existing?.info;
    let latestWallTime = existing?.updatedAt ?? new Date(0).toISOString();

    for (const operation of sorted) {
      if (shouldContinue && !shouldContinue()) {
        const error = new Error("导入已暂停");
        error.name = "ImportPaused";
        throw error;
      }
      if (!existingIds.has(operation.id)) {
        snapshotList.push(operation);
        existingIds.add(operation.id);
        applied += 1;
        onProgress?.(applied, newOperations.length);
      }
      if (operation.wallTime > latestWallTime)
        latestWallTime = operation.wallTime;
      if (operation.type === "project.create") {
        projectInfo = {
          ...operation.project,
          updatedAt: latestWallTime,
          ...(operation.timelineDuration
            ? { timelineDuration: operation.timelineDuration }
            : {}),
        };
      } else if (operation.type === "project.rename" && projectInfo) {
        projectInfo = {
          ...projectInfo,
          name: operation.name,
          updatedAt: latestWallTime,
        };
      }
    }

    if (!projectInfo) throw new Error("无法从导入包中确定项目信息");

    const headSet = new Set<string>(snapshotList.flatMap((op) => op.parents));
    for (const op of snapshotList) headSet.delete(op.id);

    this.operations.set(projectId, snapshotList);
    this.projectRecords.set(projectId, {
      info: projectInfo,
      headIds: Array.from(headSet).sort(),
      operationCount: snapshotList.length,
      updatedAt: latestWallTime,
    });

    for (const operation of newOperations) {
      this.emit({
        type: "operation",
        projectId: operation.projectId,
        operation,
      });
    }

    return {
      imported: applied,
      skipped: sorted.length - applied,
      projectId,
      headIds: Array.from(headSet).sort(),
      total: sorted.length,
    };
  }

  async putMedia(projectId: string, stored: StoredMedia): Promise<void> {
    this.media.set(projectId, stored);
    this.emit({ type: "media", projectId });
  }

  async getMedia(projectId: string): Promise<StoredMedia | null> {
    return this.media.get(projectId) ?? null;
  }

  async deleteMediaBlob(projectId: string): Promise<void> {
    const stored = this.media.get(projectId);
    if (!stored) return;
    const { blob: _blob, ...withoutBlob } = stored;
    this.media.set(projectId, withoutBlob);
    this.emit({ type: "media", projectId });
  }

  subscribe(listener: (event: StorageEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected emit(event: StorageEvent) {
    this.listeners.forEach((listener) => listener(event));
  }

  async reset(): Promise<void> {
    this.operations.clear();
    this.projectRecords.clear();
    this.media.clear();
    this.listeners.clear();
  }
}

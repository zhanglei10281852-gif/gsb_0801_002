import type { Operation } from '../../model/operations';
import type {
  ProjectRecord,
  StoredMedia,
  StorageAdapter,
  StorageEvent
} from './StorageAdapter';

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
  private clientLabel = '当前窗口';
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
      b.updatedAt.localeCompare(a.updatedAt)
    );
  }

  async getProject(projectId: string): Promise<ProjectRecord | null> {
    return this.projectRecords.get(projectId) ?? null;
  }

  async getOperations(projectId: string): Promise<Operation[]> {
    return [...(this.operations.get(projectId) ?? [])];
  }

  async appendOperation(operation: Operation, headIds: string[]): Promise<void> {
    if (!this.initialized) throw new Error('存储尚未初始化');
    const list = this.operations.get(operation.projectId) ?? [];
    if (list.some((item) => item.id === operation.id)) return;
    list.push(operation);
    this.operations.set(operation.projectId, list);
    const existing = this.projectRecords.get(operation.projectId);
    const updatedAt = operation.wallTime;
    const nextRecord: ProjectRecord =
      operation.type === 'project.create'
        ? {
            info: { ...operation.project, updatedAt },
            headIds,
            operationCount: list.length,
            updatedAt
          }
        : {
            info: existing
              ? {
                  ...existing.info,
                  name: operation.type === 'project.rename' ? operation.name : existing.info.name,
                  updatedAt
                }
              : (() => {
                  throw new Error(`项目不存在: ${operation.projectId}`);
                })(),
            headIds,
            operationCount: list.length,
            updatedAt
          };
    this.projectRecords.set(operation.projectId, nextRecord);
    this.emit({ type: 'operation', projectId: operation.projectId, operation });
  }

  async putMedia(projectId: string, stored: StoredMedia): Promise<void> {
    this.media.set(projectId, stored);
    this.emit({ type: 'media', projectId });
  }

  async getMedia(projectId: string): Promise<StoredMedia | null> {
    return this.media.get(projectId) ?? null;
  }

  async deleteMediaBlob(projectId: string): Promise<void> {
    const stored = this.media.get(projectId);
    if (!stored) return;
    const { blob: _blob, ...withoutBlob } = stored;
    this.media.set(projectId, withoutBlob);
    this.emit({ type: 'media', projectId });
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

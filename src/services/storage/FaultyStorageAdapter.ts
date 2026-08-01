import type { Operation } from '../../model/operations';
import type { MemoryStorageAdapter } from './MemoryStorageAdapter';
import type {
  BatchImportResult,
  ProjectRecord,
  StoredMedia,
  StorageAdapter,
  StorageEvent
} from './StorageAdapter';

export type FaultyMethod =
  | 'init'
  | 'appendOperation'
  | 'importOperations'
  | 'putMedia'
  | 'getMedia'
  | 'getOperations'
  | 'listProjects';

export class FaultyStorageAdapter implements StorageAdapter {
  private failures: Partial<Record<FaultyMethod, Error>> = {};

  constructor(private readonly inner: MemoryStorageAdapter) {}

  fail(method: FaultyMethod, message: string): void {
    this.failures[method] = new Error(message);
  }

  clearFailures(): void {
    this.failures = {};
  }

  private maybeFail(method: FaultyMethod): void {
    const error = this.failures[method];
    if (error) throw error;
  }

  async init(): Promise<void> {
    this.maybeFail('init');
    return this.inner.init();
  }

  async getClientId(): Promise<string> {
    return this.inner.getClientId();
  }

  async setClientLabel(label: string): Promise<void> {
    return this.inner.setClientLabel(label);
  }

  async getClientLabel(): Promise<string> {
    return this.inner.getClientLabel();
  }

  async listProjects(): Promise<ProjectRecord[]> {
    this.maybeFail('listProjects');
    return this.inner.listProjects();
  }

  async getProject(projectId: string): Promise<ProjectRecord | null> {
    return this.inner.getProject(projectId);
  }

  async getOperations(projectId: string): Promise<Operation[]> {
    this.maybeFail('getOperations');
    return this.inner.getOperations(projectId);
  }

  async appendOperation(operation: Operation, headIds: string[]): Promise<void> {
    this.maybeFail('appendOperation');
    return this.inner.appendOperation(operation, headIds);
  }

  async importOperations(
    projectId: string,
    operations: Operation[],
    onProgress?: (applied: number, total: number) => void,
    shouldContinue?: () => boolean
  ): Promise<BatchImportResult> {
    this.maybeFail('importOperations');
    return this.inner.importOperations(projectId, operations, onProgress, shouldContinue);
  }

  async putMedia(projectId: string, media: StoredMedia): Promise<void> {
    this.maybeFail('putMedia');
    return this.inner.putMedia(projectId, media);
  }

  async getMedia(projectId: string): Promise<StoredMedia | null> {
    this.maybeFail('getMedia');
    return this.inner.getMedia(projectId);
  }

  async deleteMediaBlob(projectId: string): Promise<void> {
    return this.inner.deleteMediaBlob(projectId);
  }

  subscribe(listener: (event: StorageEvent) => void): () => void {
    return this.inner.subscribe(listener);
  }
}

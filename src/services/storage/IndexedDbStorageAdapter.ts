import type { Operation } from '../../model/operations';
import type {
  ProjectRecord,
  StoredMedia,
  StorageAdapter,
  StorageEvent
} from './StorageAdapter';

const DB_NAME = 'local-media-review-station';
const DB_VERSION = 1;
const CHANNEL_NAME = 'local-media-review-station';
const STORE_META = 'meta';
const STORE_PROJECTS = 'projects';
const STORE_OPERATIONS = 'operations';
const STORE_MEDIA = 'media';

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      if (!db.objectStoreNames.contains(STORE_OPERATIONS)) {
        const store = db.createObjectStore(STORE_OPERATIONS, { keyPath: ['projectId', 'id'] });
        store.createIndex('projectId', 'projectId');
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) db.createObjectStore(STORE_MEDIA, { keyPath: 'projectId' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('无法打开 IndexedDB'));
  });
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
  });
}

function transactionToPromise(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB 事务失败'));
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB 事务中止'));
  });
}

function createClientId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `client-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export class IndexedDbStorageAdapter implements StorageAdapter {
  private db: IDBDatabase | null = null;
  private channel: BroadcastChannel | null = null;
  private listeners = new Set<(event: StorageEvent) => void>();

  async init(): Promise<void> {
    this.db = await openDatabase();
    const clientId = await this.getMeta('clientId');
    if (!clientId) await this.setMeta('clientId', createClientId());
    const label = await this.getMeta('clientLabel');
    if (!label) await this.setMeta('clientLabel', '当前窗口');
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(CHANNEL_NAME);
      this.channel.onmessage = (event: MessageEvent<StorageEvent>) => {
        this.listeners.forEach((listener) => listener(event.data));
      };
    }
  }

  private async getMeta(key: string): Promise<string | undefined> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_META, 'readonly');
    const value = await requestToPromise(transaction.objectStore(STORE_META).get(key));
    await transactionToPromise(transaction);
    return value as string | undefined;
  }

  private async setMeta(key: string, value: string): Promise<void> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_META, 'readwrite');
    transaction.objectStore(STORE_META).put(value, key);
    await transactionToPromise(transaction);
  }

  async getClientId(): Promise<string> {
    return (await this.getMeta('clientId')) ?? createClientId();
  }

  async setClientLabel(label: string): Promise<void> {
    await this.setMeta('clientLabel', label);
  }

  async getClientLabel(): Promise<string> {
    return (await this.getMeta('clientLabel')) ?? '当前窗口';
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_PROJECTS, 'readonly');
    const records = (await requestToPromise(transaction.objectStore(STORE_PROJECTS).getAll())) as ProjectRecord[];
    await transactionToPromise(transaction);
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getProject(projectId: string): Promise<ProjectRecord | null> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_PROJECTS, 'readonly');
    const record = (await requestToPromise(
      transaction.objectStore(STORE_PROJECTS).get(projectId)
    )) as ProjectRecord | undefined;
    await transactionToPromise(transaction);
    return record ?? null;
  }

  async getOperations(projectId: string): Promise<Operation[]> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_OPERATIONS, 'readonly');
    const index = transaction.objectStore(STORE_OPERATIONS).index('projectId');
    const operations = (await requestToPromise(index.getAll(projectId))) as Operation[];
    await transactionToPromise(transaction);
    return operations;
  }

  async appendOperation(operation: Operation, headIds: string[]): Promise<void> {
    const db = this.ensureDb();
    const transaction = db.transaction([STORE_PROJECTS, STORE_OPERATIONS], 'readwrite');
    const operationStore = transaction.objectStore(STORE_OPERATIONS);
    const projectStore = transaction.objectStore(STORE_PROJECTS);
    const existingRequest = operationStore.get([operation.projectId, operation.id]);
    const previousRequest = projectStore.get(operation.projectId);
    const [existing, previous] = (await Promise.all([
      requestToPromise(existingRequest),
      requestToPromise(previousRequest)
    ])) as [Operation | undefined, ProjectRecord | undefined];
    const shouldPutOperation = !existing;
    if (operation.type !== 'project.create' && !previous) {
      transaction.abort();
      throw new Error(`项目不存在: ${operation.projectId}`);
    }
    if (shouldPutOperation) operationStore.put(operation);
    const info =
      operation.type === 'project.create'
        ? { ...operation.project, updatedAt: operation.wallTime }
        : {
            ...previous!.info,
            name: operation.type === 'project.rename' ? operation.name : previous!.info.name,
            updatedAt: operation.wallTime
          };
    projectStore.put({
      info,
      headIds,
      operationCount: (previous?.operationCount ?? 0) + (shouldPutOperation ? 1 : 0),
      updatedAt: operation.wallTime
    });
    await transactionToPromise(transaction);
    this.broadcast({ type: 'operation', projectId: operation.projectId, operation });
  }

  async putMedia(projectId: string, media: StoredMedia): Promise<void> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_MEDIA, 'readwrite');
    transaction.objectStore(STORE_MEDIA).put({ projectId, ...media });
    await transactionToPromise(transaction);
    this.broadcast({ type: 'media', projectId });
  }

  async getMedia(projectId: string): Promise<StoredMedia | null> {
    const db = this.ensureDb();
    const transaction = db.transaction(STORE_MEDIA, 'readonly');
    const record = (await requestToPromise(
      transaction.objectStore(STORE_MEDIA).get(projectId)
    )) as (StoredMedia & { projectId: string }) | undefined;
    await transactionToPromise(transaction);
    if (!record) return null;
    const { projectId: _projectId, ...stored } = record;
    return stored;
  }

  async deleteMediaBlob(projectId: string): Promise<void> {
    const stored = await this.getMedia(projectId);
    if (!stored) return;
    const { blob: _blob, ...withoutBlob } = stored;
    await this.putMedia(projectId, withoutBlob);
  }

  subscribe(listener: (event: StorageEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private broadcast(event: StorageEvent): void {
    this.listeners.forEach((listener) => listener(event));
    this.channel?.postMessage(event);
  }

  private ensureDb(): IDBDatabase {
    if (!this.db) throw new Error('IndexedDB 尚未初始化');
    return this.db;
  }
}

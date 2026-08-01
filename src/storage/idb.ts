import type { LoadedProject, ProjectEvent, ProjectMeta } from '../types';
import { StorageAdapter } from './adapter';
import {
  NotFoundStorageError,
  QuotaExceededStorageError,
  StorageError,
  isQuotaExceeded,
} from './errors';

const DB_NAME = 'media-review-desk';
const DB_VERSION = 1;
const STORE_PROJECTS = 'projects';
const STORE_EVENTS = 'events';
const STORE_MEDIA = 'media';

interface ProjectRecord extends ProjectMeta {}

interface EventRecord {
  projectId: string;
  seq: number;
  event: ProjectEvent;
}

interface MediaRecord {
  projectId: string;
  blob: Blob;
}

/**
 * 基于 IndexedDB 的存储适配器。
 *
 * 事件存储使用 [projectId, seq] 复合键，appendEvent 在同一个
 * readwrite 事务内读取当前最大 seq 并写入新记录，从而保证：
 *   1. 单条事件原子落盘（不会出现半条批注）；
 *   2. 跨窗口的 seq 全局唯一、单调递增。
 */
export class IndexedDbStorageAdapter implements StorageAdapter {
  private db: IDBDatabase | null = null;
  private readonly dbName: string;

  constructor(dbName: string = DB_NAME) {
    this.dbName = dbName;
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (typeof indexedDB === 'undefined') {
      throw new StorageError('当前环境不支持 IndexedDB');
    }
    this.db = await openDb(this.dbName);
  }

  private requireDb(): IDBDatabase {
    if (!this.db) throw new StorageError('存储尚未初始化，请先调用 init()');
    return this.db;
  }

  async listProjects(): Promise<ProjectMeta[]> {
    await this.init();
    const db = this.requireDb();
    const records = await getAll<ProjectRecord>(db, STORE_PROJECTS);
    return records
      .map((r) => stripKey(r))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async loadProject(projectId: string): Promise<LoadedProject> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction([STORE_PROJECTS, STORE_EVENTS, STORE_MEDIA], 'readonly');
    const metaStore = tx.objectStore(STORE_PROJECTS);
    const eventStore = tx.objectStore(STORE_EVENTS);
    const mediaStore = tx.objectStore(STORE_MEDIA);

    const [meta, eventRecords, mediaRec] = await Promise.all([
      reqToPromise<ProjectRecord | undefined>(metaStore.get(projectId)),
      reqToPromise<EventRecord[]>(eventStore.index('byProject').getAll(projectId)),
      reqToPromise<MediaRecord | undefined>(mediaStore.get(projectId)),
    ]);
    await txDone(tx);

    if (!meta) throw new NotFoundStorageError(`项目不存在: ${projectId}`);

    const events = eventRecords
      .sort((a, b) => a.seq - b.seq)
      .map((r) => r.event);

    return {
      meta: stripKey(meta),
      events,
      media: mediaRec?.blob ?? null,
    };
  }

  async createProject(
    meta: ProjectMeta,
    event: ProjectEvent,
    media: Blob | null,
  ): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(
      [STORE_PROJECTS, STORE_EVENTS, STORE_MEDIA],
      'readwrite',
    );
    try {
      const assignedSeq = 1;
      const eventWithSeq: ProjectEvent = { ...event, seq: assignedSeq };
      tx.objectStore(STORE_PROJECTS).put({ ...meta });
      tx.objectStore(STORE_EVENTS).put({
        projectId: meta.id,
        seq: assignedSeq,
        event: eventWithSeq,
      } satisfies EventRecord);
      if (media) {
        tx.objectStore(STORE_MEDIA).put({ projectId: meta.id, blob: media } satisfies MediaRecord);
      }
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async appendEvent(projectId: string, event: ProjectEvent): Promise<number> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction([STORE_EVENTS, STORE_PROJECTS], 'readwrite');
    try {
      const eventStore = tx.objectStore(STORE_EVENTS);
      const projectStore = tx.objectStore(STORE_PROJECTS);

      const range = IDBKeyRange.bound([projectId, 0], [projectId, Number.MAX_SAFE_INTEGER]);
      const allEvents = await reqToPromise<EventRecord[]>(
        eventStore.index('byProject').getAll(range),
      );
      const maxSeq = allEvents.reduce((m, r) => Math.max(m, r.seq), 0);
      const nextSeq = maxSeq + 1;
      const eventWithSeq: ProjectEvent = { ...event, seq: nextSeq };

      eventStore.put({
        projectId,
        seq: nextSeq,
        event: eventWithSeq,
      } satisfies EventRecord);

      const now = Date.now();
      const metaReq = projectStore.get(projectId) as IDBRequest<ProjectRecord | undefined>;
      const meta = await reqToPromise<ProjectRecord | undefined>(metaReq);
      if (meta) {
        projectStore.put({ ...stripKey(meta), updatedAt: now });
      }

      await txDone(tx);
      return nextSeq;
    } catch (err) {
      throw wrapError(err);
    }
  }

  async putMedia(projectId: string, media: Blob): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction([STORE_MEDIA, STORE_PROJECTS], 'readwrite');
    try {
      tx.objectStore(STORE_MEDIA).put({ projectId, blob: media } satisfies MediaRecord);
      const metaReq = tx.objectStore(STORE_PROJECTS).get(projectId) as IDBRequest<
        ProjectRecord | undefined
      >;
      const meta = await reqToPromise<ProjectRecord | undefined>(metaReq);
      if (meta) {
        tx.objectStore(STORE_PROJECTS).put({
          ...stripKey(meta),
          mediaPersisted: true,
          updatedAt: Date.now(),
        });
      }
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async updateMeta(projectId: string, changes: Partial<ProjectMeta>): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    try {
      const meta = await reqToPromise<ProjectRecord | undefined>(
        tx.objectStore(STORE_PROJECTS).get(projectId),
      );
      if (!meta) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
      tx.objectStore(STORE_PROJECTS).put({
        ...stripKey(meta),
        ...changes,
        updatedAt: Date.now(),
      });
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(
      [STORE_PROJECTS, STORE_EVENTS, STORE_MEDIA],
      'readwrite',
    );
    try {
      tx.objectStore(STORE_PROJECTS).delete(projectId);
      const range = IDBKeyRange.bound([projectId, 0], [projectId, Number.MAX_SAFE_INTEGER]);
      eventStoreDelete(tx.objectStore(STORE_EVENTS), range);
      tx.objectStore(STORE_MEDIA).delete(projectId);
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async close(): Promise<void> {
    this.db?.close();
    this.db = null;
  }
}

function openDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_EVENTS)) {
        const store = db.createObjectStore(STORE_EVENTS, {
          keyPath: ['projectId', 'seq'],
        });
        store.createIndex('byProject', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: 'projectId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(wrapError(req.error));
    req.onblocked = () => reject(new StorageError('数据库被其它标签页阻塞，请关闭旧版本页面'));
  });
}

function getAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  const tx = db.transaction(store, 'readonly');
  return reqToPromise<T[]>(tx.objectStore(store).getAll()).finally(() => {
    tx.abort();
  });
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(wrapError(req.error));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(wrapError(tx.error));
    tx.onabort = () => reject(wrapError(tx.error ?? new DOMException('事务被中止', 'AbortError')));
  });
}

function eventStoreDelete(store: IDBObjectStore, range: IDBKeyRange): void {
  store.delete(range);
}

function stripKey<T>(record: T): T {
  if (record && typeof record === 'object') {
    const { ...rest } = record as Record<string, unknown>;
    return rest as T;
  }
  return record;
}

function wrapError(err: unknown): StorageError {
  if (isQuotaExceeded(err)) return new QuotaExceededStorageError(undefined, err);
  if (err instanceof StorageError) return err;
  if (err instanceof DOMException) return new StorageError(err.message, err);
  if (err instanceof Error) return new StorageError(err.message, err);
  return new StorageError(String(err));
}

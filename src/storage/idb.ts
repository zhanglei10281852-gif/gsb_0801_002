import type {
  ImportRecord,
  LoadedProject,
  ProjectEvent,
  ProjectMeta,
} from "../types";
import { StorageAdapter } from "./adapter";
import {
  NotFoundStorageError,
  QuotaExceededStorageError,
  StorageError,
  isQuotaExceeded,
} from "./errors";

const DB_NAME = "media-review-desk";
const DB_VERSION = 2;
const STORE_PROJECTS = "projects";
const STORE_EVENTS = "events";
const STORE_MEDIA = "media";
const STORE_IMPORTS = "imports";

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

interface ImportRecordEntry extends ImportRecord {}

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
    if (typeof indexedDB === "undefined") {
      throw new StorageError("当前环境不支持 IndexedDB");
    }
    this.db = await openDb(this.dbName);
  }

  private requireDb(): IDBDatabase {
    if (!this.db) throw new StorageError("存储尚未初始化，请先调用 init()");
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
    const tx = db.transaction(
      [STORE_PROJECTS, STORE_EVENTS, STORE_MEDIA],
      "readonly",
    );
    const metaStore = tx.objectStore(STORE_PROJECTS);
    const eventStore = tx.objectStore(STORE_EVENTS);
    const mediaStore = tx.objectStore(STORE_MEDIA);

    const [meta, eventRecords, mediaRec] = await Promise.all([
      reqToPromise<ProjectRecord | undefined>(metaStore.get(projectId)),
      reqToPromise<EventRecord[]>(
        eventStore.index("byProject").getAll(projectId),
      ),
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
      "readwrite",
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
        tx.objectStore(STORE_MEDIA).put({
          projectId: meta.id,
          blob: media,
        } satisfies MediaRecord);
      }
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async appendEvent(projectId: string, event: ProjectEvent): Promise<number> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction([STORE_EVENTS, STORE_PROJECTS], "readwrite");
    try {
      const eventStore = tx.objectStore(STORE_EVENTS);
      const projectStore = tx.objectStore(STORE_PROJECTS);

      const range = IDBKeyRange.bound(
        [projectId, 0],
        [projectId, Number.MAX_SAFE_INTEGER],
      );
      const allEvents = await reqToPromise<EventRecord[]>(
        eventStore.index("byProject").getAll(range),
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
      const metaReq = projectStore.get(projectId) as IDBRequest<
        ProjectRecord | undefined
      >;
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
    const tx = db.transaction([STORE_MEDIA, STORE_PROJECTS], "readwrite");
    try {
      tx.objectStore(STORE_MEDIA).put({
        projectId,
        blob: media,
      } satisfies MediaRecord);
      const metaReq = tx
        .objectStore(STORE_PROJECTS)
        .get(projectId) as IDBRequest<ProjectRecord | undefined>;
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

  async updateMeta(
    projectId: string,
    changes: Partial<ProjectMeta>,
  ): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(STORE_PROJECTS, "readwrite");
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
      [STORE_PROJECTS, STORE_EVENTS, STORE_MEDIA, STORE_IMPORTS],
      "readwrite",
    );
    try {
      tx.objectStore(STORE_PROJECTS).delete(projectId);
      const range = IDBKeyRange.bound(
        [projectId, 0],
        [projectId, Number.MAX_SAFE_INTEGER],
      );
      eventStoreDelete(tx.objectStore(STORE_EVENTS), range);
      tx.objectStore(STORE_MEDIA).delete(projectId);
      // 清理关联的导入记录
      const allImports = await reqToPromise<ImportRecordEntry[]>(
        tx.objectStore(STORE_IMPORTS).getAll(),
      );
      for (const imp of allImports) {
        if (imp.projectId === projectId) {
          tx.objectStore(STORE_IMPORTS).delete(imp.packageId);
        }
      }
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async appendEvents(projectId: string, events: ProjectEvent[]): Promise<number> {
    if (events.length === 0) {
      const existing = await this.existingEventIds(projectId);
      return existing.size;
    }
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction([STORE_EVENTS, STORE_PROJECTS], "readwrite");
    try {
      const eventStore = tx.objectStore(STORE_EVENTS);
      const range = IDBKeyRange.bound(
        [projectId, 0],
        [projectId, Number.MAX_SAFE_INTEGER],
      );
      const allEvents = await reqToPromise<EventRecord[]>(
        eventStore.index("byProject").getAll(range),
      );
      let nextSeq = allEvents.reduce((m, r) => Math.max(m, r.seq), 0) + 1;
      const startSeq = nextSeq;
      for (const event of events) {
        const stored: ProjectEvent = { ...event, seq: nextSeq };
        eventStore.put({
          projectId,
          seq: nextSeq,
          event: stored,
        } satisfies EventRecord);
        nextSeq++;
      }
      const metaReq = tx.objectStore(STORE_PROJECTS).get(projectId) as IDBRequest<
        ProjectRecord | undefined
      >;
      const meta = await reqToPromise<ProjectRecord | undefined>(metaReq);
      if (meta) {
        tx.objectStore(STORE_PROJECTS).put({
          ...stripKey(meta),
          updatedAt: Date.now(),
        });
      }
      await txDone(tx);
      return startSeq;
    } catch (err) {
      throw wrapError(err);
    }
  }

  async existingEventIds(projectId: string): Promise<Set<string>> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(STORE_EVENTS, "readonly");
    const range = IDBKeyRange.bound(
      [projectId, 0],
      [projectId, Number.MAX_SAFE_INTEGER],
    );
    const records = await reqToPromise<EventRecord[]>(
      tx.objectStore(STORE_EVENTS).index("byProject").getAll(range),
    );
    await txDone(tx);
    return new Set(records.map((r) => r.event.id));
  }

  async getImport(packageId: string): Promise<ImportRecord | null> {
    await this.init();
    const db = this.requireDb();
    const record = await reqToPromise<ImportRecordEntry | undefined>(
      db.transaction(STORE_IMPORTS, "readonly").objectStore(STORE_IMPORTS).get(packageId),
    );
    return record ? stripKey(record) : null;
  }

  async putImport(record: ImportRecord): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(STORE_IMPORTS, "readwrite");
    try {
      tx.objectStore(STORE_IMPORTS).put({ ...record });
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async deleteImport(packageId: string): Promise<void> {
    await this.init();
    const db = this.requireDb();
    const tx = db.transaction(STORE_IMPORTS, "readwrite");
    try {
      tx.objectStore(STORE_IMPORTS).delete(packageId);
      await txDone(tx);
    } catch (err) {
      throw wrapError(err);
    }
  }

  async listPendingImports(): Promise<ImportRecord[]> {
    await this.init();
    const db = this.requireDb();
    const records = await reqToPromise<ImportRecordEntry[]>(
      db.transaction(STORE_IMPORTS, "readonly").objectStore(STORE_IMPORTS).getAll(),
    );
    return records
      .map((r) => stripKey(r))
      .filter((r) => r.status === "active" || r.status === "paused");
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
        db.createObjectStore(STORE_PROJECTS, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(STORE_EVENTS)) {
        const store = db.createObjectStore(STORE_EVENTS, {
          keyPath: ["projectId", "seq"],
        });
        store.createIndex("byProject", "projectId", { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_MEDIA)) {
        db.createObjectStore(STORE_MEDIA, { keyPath: "projectId" });
      }
      if (!db.objectStoreNames.contains(STORE_IMPORTS)) {
        db.createObjectStore(STORE_IMPORTS, { keyPath: "packageId" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(wrapError(req.error));
    req.onblocked = () =>
      reject(new StorageError("数据库被其它标签页阻塞，请关闭旧版本页面"));
  });
}

function getAll<T>(db: IDBDatabase, store: string): Promise<T[]> {
  const tx = db.transaction(store, "readonly");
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
    tx.onabort = () =>
      reject(
        wrapError(tx.error ?? new DOMException("事务被中止", "AbortError")),
      );
  });
}

function eventStoreDelete(store: IDBObjectStore, range: IDBKeyRange): void {
  store.delete(range);
}

function stripKey<T>(record: T): T {
  if (record && typeof record === "object") {
    const { ...rest } = record as Record<string, unknown>;
    return rest as T;
  }
  return record;
}

function wrapError(err: unknown): StorageError {
  if (isQuotaExceeded(err))
    return new QuotaExceededStorageError(undefined, err);
  if (err instanceof StorageError) return err;
  if (err instanceof DOMException) return new StorageError(err.message, err);
  if (err instanceof Error) return new StorageError(err.message, err);
  return new StorageError(String(err));
}

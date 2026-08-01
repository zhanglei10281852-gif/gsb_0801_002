/**
 * IndexedDB 低层后端。仅此文件与 IDB API 打交道，向上暴露事务化 KV。
 * 崩溃时未完成的事务由浏览器自动回滚，天然满足「不写半条记录」。
 */

import { STORES, type LowBackend, type LowTx } from './backend';

const DB_NAME = 'field-review-desk';
const DB_VERSION = 3;

export class IdbBackend implements LowBackend {
  private db: IDBDatabase | null = null;
  private opening: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (this.db) return Promise.resolve(this.db);
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const name of Object.values(STORES)) {
          if (db.objectStoreNames.contains(name)) continue;
          const store = db.createObjectStore(name);
          if (
            name === STORES.annotations ||
            name === STORES.ops ||
            name === STORES.conflicts ||
            name === STORES.approvals
          ) {
            store.createIndex('by_project', 'projectId', { unique: false });
          }
        }
      };
      req.onsuccess = () => {
        this.db = req.result;
        this.db.onversionchange = () => this.close();
        resolve(this.db);
      };
      req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'));
      req.onblocked = () => reject(new Error('indexedDB upgrade blocked by another tab'));
    });
    return this.opening;
  }

  async transact<T>(
    stores: string[],
    mode: 'readonly' | 'readwrite',
    fn: (tx: LowTx) => Promise<T>,
  ): Promise<T> {
    const db = await this.openDb();
    const tx = db.transaction(stores, mode);
    const low = new IdbLowTx(tx);
    let result: T;
    try {
      // 连续 await IDB 请求属于微任务链，事务保持活跃直至 fn 完成。
      result = await fn(low);
      await txDone(tx);
    } catch (err) {
      try {
        tx.abort();
      } catch {
        /* 事务可能已结束 */
      }
      throw err;
    }
    return result;
  }

  close(): void {
    this.db?.close();
    this.db = null;
    this.opening = null;
  }
}

class IdbLowTx implements LowTx {
  constructor(private readonly tx: IDBTransaction) {}

  get<T>(store: string, key: string): Promise<T | undefined> {
    return reqToPromise<T | undefined>(this.tx.objectStore(store).get(key));
  }

  async put(store: string, key: string, value: unknown): Promise<void> {
    await reqToPromise(this.tx.objectStore(store).put(value as never, key));
  }

  async del(store: string, key: string): Promise<void> {
    await reqToPromise(this.tx.objectStore(store).delete(key));
  }

  getAllByProject<T>(store: string, projectId: string): Promise<T[]> {
    const index = this.tx.objectStore(store).index('by_project');
    return reqToPromise<T[]>(index.getAll(projectId));
  }

  getAll<T>(store: string): Promise<T[]> {
    return reqToPromise<T[]>(this.tx.objectStore(store).getAll());
  }
}

function reqToPromise<T>(req: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result as T);
    req.onerror = () => reject(req.error ?? new Error('indexedDB request failed'));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('indexedDB transaction failed'));
    tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'));
  });
}

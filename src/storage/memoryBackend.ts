/**
 * 内存低层后端：与 IndexedDB 后端语义一致（事务快照 + 失败回滚），
 * 用于单元测试与故障注入。
 */

import { STORES, type LowBackend, type LowTx } from './backend';

type StoreMap = Map<string, unknown>;

export class MemoryBackend implements LowBackend {
  private data = new Map<string, StoreMap>();
  /** 测试用：在下一次 readwrite 事务提交前抛出错误，模拟事务半途崩溃。 */
  public failNextCommit: (() => Error) | null = null;

  private store(name: string): StoreMap {
    let s = this.data.get(name);
    if (!s) {
      s = new Map();
      this.data.set(name, s);
    }
    return s;
  }

  async transact<T>(
    stores: string[],
    mode: 'readonly' | 'readwrite',
    fn: (tx: LowTx) => Promise<T>,
  ): Promise<T> {
    // 写事务先快照，fn 抛错即整体回滚，对齐 IDB 事务的原子语义。
    const backup = new Map<string, StoreMap>();
    if (mode === 'readwrite') {
      for (const name of stores) backup.set(name, new Map(this.store(name)));
    }
    const tx = new MemoryLowTx(this);
    try {
      const result = await fn(tx);
      if (mode === 'readwrite' && this.failNextCommit) {
        const fail = this.failNextCommit;
        this.failNextCommit = null;
        throw fail();
      }
      return result;
    } catch (err) {
      if (mode === 'readwrite') {
        for (const [name, map] of backup) this.data.set(name, map);
      }
      throw err;
    }
  }

  get<T>(store: string, key: string): Promise<T | undefined> {
    return Promise.resolve(this.store(store).get(key) as T | undefined);
  }

  put(store: string, key: string, value: unknown): Promise<void> {
    this.store(store).set(key, structuredClone(value));
    return Promise.resolve();
  }

  del(store: string, key: string): Promise<void> {
    this.store(store).delete(key);
    return Promise.resolve();
  }

  getAllByProject<T>(store: string, projectId: string): Promise<T[]> {
    const out: T[] = [];
    for (const v of this.store(store).values()) {
      if ((v as { projectId?: string }).projectId === projectId) out.push(v as T);
    }
    return Promise.resolve(out);
  }

  getAll<T>(store: string): Promise<T[]> {
    return Promise.resolve([...this.store(store).values()] as T[]);
  }

  close(): void {
    // 无资源需要释放
  }
}

class MemoryLowTx implements LowTx {
  constructor(private readonly backend: MemoryBackend) {}
  get<T>(store: string, key: string): Promise<T | undefined> {
    return this.backend.get(store, key);
  }
  put(store: string, key: string, value: unknown): Promise<void> {
    return this.backend.put(store, key, value);
  }
  del(store: string, key: string): Promise<void> {
    return this.backend.del(store, key);
  }
  getAllByProject<T>(store: string, projectId: string): Promise<T[]> {
    return this.backend.getAllByProject(store, projectId);
  }
  getAll<T>(store: string): Promise<T[]> {
    return this.backend.getAll(store);
  }
}

export { STORES };

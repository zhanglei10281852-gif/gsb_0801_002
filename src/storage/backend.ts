/**
 * 低层后端抽象：给核心逻辑提供带事务的 KV 能力。
 * IndexedDB 与内存实现都遵守同一契约，保证语义可互换。
 */

export interface LowTx {
  get<T>(store: string, key: string): Promise<T | undefined>;
  put(store: string, key: string, value: unknown): Promise<void>;
  del(store: string, key: string): Promise<void>;
  getAllByProject<T>(store: string, projectId: string): Promise<T[]>;
  getAll<T>(store: string): Promise<T[]>;
}

export interface LowBackend {
  transact<T>(
    stores: string[],
    mode: 'readonly' | 'readwrite',
    fn: (tx: LowTx) => Promise<T>,
  ): Promise<T>;
  close(): void;
}

export const STORES = {
  projects: 'projects',
  annotations: 'annotations',
  ops: 'ops',
  conflicts: 'conflicts',
  media: 'media',
  playback: 'playback',
  meta: 'meta',
  imports: 'imports',
  approvals: 'approvals',
} as const;

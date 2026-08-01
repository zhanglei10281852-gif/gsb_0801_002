import type { Operation } from '../core/oplog';
import { compareOps } from '../core/oplog';
import {
  StorageError,
  type ImportLedger,
  type OpRecord,
  type ProjectSummary,
  type StorageAdapter,
  type StoredMediaBlob,
} from './StorageAdapter';

/**
 * IndexedDB implementation of StorageAdapter.
 * -----------------------------------------------------------------------------
 * Object stores:
 *   - projects:   keyPath "id"                → { id, name, createdAt, updatedAt }
 *   - ops:        keyPath "opId"              → the Operation, index by projectId
 *   - media:      keyPath ["projectId","mediaId"] → StoredMediaBlob (Blob bytes)
 *
 * Ops are keyed by their globally-unique opId (NOT by seq): two windows editing
 * concurrently can legitimately mint the same seq, and keying by seq would let
 * one silently overwrite the other. Total order for replay is derived at read
 * time by sorting on (seq, ts, origin), a deterministic tiebreak.
 *
 * Atomicity: each appendOp runs in a single readwrite transaction spanning
 * `ops` + `projects`. IndexedDB commits the whole transaction or none of it, so
 * a crash mid-write can never leave a partial op — the exact guarantee replay
 * relies on. Quota errors are mapped to a StorageError('quota-exceeded') so the
 * UI can show the "storage full" state instead of crashing.
 */

const DB_NAME = 'media-review-station';
const DB_VERSION = 2;
const STORE_PROJECTS = 'projects';
const STORE_OPS = 'ops';
const STORE_MEDIA = 'media';
const STORE_IMPORTS = 'imports';

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function mapError(err: unknown): StorageError {
  const name = (err as { name?: string })?.name;
  if (name === 'QuotaExceededError') {
    return new StorageError('quota-exceeded', 'Local storage quota exceeded', err);
  }
  if (name === 'NotFoundError') {
    return new StorageError('not-found', 'Requested record not found', err);
  }
  return new StorageError('unknown', (err as Error)?.message ?? 'Unknown storage error', err);
}

export class IndexedDbAdapter implements StorageAdapter {
  private db: IDBDatabase | null = null;

  constructor(private readonly indexedDB: IDBFactory = globalThis.indexedDB) {}

  async init(): Promise<void> {
    if (this.db) return;
    if (!this.indexedDB) {
      throw new StorageError('unavailable', 'IndexedDB is not available in this environment');
    }
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_OPS)) {
          const ops = db.createObjectStore(STORE_OPS, { keyPath: 'opId' });
          ops.createIndex('byProject', 'projectId', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_MEDIA)) {
          db.createObjectStore(STORE_MEDIA, { keyPath: ['projectId', 'mediaId'] });
        }
        if (!db.objectStoreNames.contains(STORE_IMPORTS)) {
          db.createObjectStore(STORE_IMPORTS, { keyPath: 'checksum' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(mapError(req.error));
    });
  }

  private require(): IDBDatabase {
    if (!this.db) throw new StorageError('unavailable', 'Storage not initialized');
    return this.db;
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const db = this.require();
    const tx = db.transaction([STORE_PROJECTS, STORE_OPS], 'readonly');
    const projects = await promisify(tx.objectStore(STORE_PROJECTS).getAll());
    const result: ProjectSummary[] = [];
    for (const p of projects as Array<Omit<ProjectSummary, 'opCount'>>) {
      const idx = tx.objectStore(STORE_OPS).index('byProject');
      const count = await promisify(idx.count(IDBKeyRange.only(p.id)));
      result.push({ ...p, opCount: count });
    }
    return result.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async appendOp(projectId: string, op: Operation): Promise<void> {
    const db = this.require();
    return new Promise<void>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction([STORE_OPS, STORE_PROJECTS], 'readwrite');
      } catch (err) {
        reject(mapError(err));
        return;
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(mapError(tx.error));
      tx.onerror = () => reject(mapError(tx.error));

      const opsStore = tx.objectStore(STORE_OPS);
      // Store as a plain record keyed by [projectId, seq].
      opsStore.put({ ...op, projectId });

      // Maintain the project summary in the same transaction so listProjects
      // and updatedAt stay consistent with the log — all-or-nothing.
      const projStore = tx.objectStore(STORE_PROJECTS);
      const getReq = projStore.get(projectId);
      getReq.onsuccess = () => {
        const existing = getReq.result as
          | { id: string; name: string; createdAt: number; updatedAt: number }
          | undefined;
        if (op.kind === 'project.create') {
          projStore.put({
            id: projectId,
            name: op.projectName,
            createdAt: op.ts,
            updatedAt: op.ts,
          });
        } else if (existing) {
          existing.updatedAt = op.ts;
          projStore.put(existing);
        }
      };
    });
  }

  async readLog(projectId: string): Promise<Operation[]> {
    const db = this.require();
    const tx = db.transaction(STORE_OPS, 'readonly');
    const idx = tx.objectStore(STORE_OPS).index('byProject');
    const rows = (await promisify(idx.getAll(IDBKeyRange.only(projectId)))) as Array<
      Operation & { projectId: string }
    >;
    return rows
      .map(({ projectId: _pid, ...op }) => op as Operation)
      .sort(compareOps);
  }

  async appendOpsBatch(records: OpRecord[], ledger: ImportLedger): Promise<number> {
    const db = this.require();
    return new Promise<number>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction([STORE_OPS, STORE_PROJECTS, STORE_IMPORTS], 'readwrite');
      } catch (err) {
        reject(mapError(err));
        return;
      }
      let newlyCommitted = 0;
      tx.oncomplete = () => resolve(newlyCommitted);
      tx.onabort = () => reject(mapError(tx.error));
      tx.onerror = () => reject(mapError(tx.error));

      const opsStore = tx.objectStore(STORE_OPS);
      const projStore = tx.objectStore(STORE_PROJECTS);

      // Append each op only if not already present (idempotent re-import). All
      // writes + the ledger cursor advance live in ONE transaction, so a crash
      // or quota abort rolls the whole chunk back together.
      for (const { projectId, op } of records) {
        const getReq = opsStore.get(op.opId);
        getReq.onsuccess = () => {
          if (getReq.result === undefined) {
            opsStore.put({ ...op, projectId });
            newlyCommitted += 1;
            // Keep the project summary consistent within the same tx.
            if (op.kind === 'project.create') {
              projStore.put({
                id: projectId,
                name: op.projectName,
                createdAt: op.ts,
                updatedAt: op.ts,
              });
            } else {
              const p = projStore.get(projectId);
              p.onsuccess = () => {
                const existing = p.result as
                  | { id: string; name: string; createdAt: number; updatedAt: number }
                  | undefined;
                if (existing) {
                  existing.updatedAt = Math.max(existing.updatedAt, op.ts);
                  projStore.put(existing);
                }
              };
            }
          }
        };
      }

      // Persist the advanced ledger in the same transaction.
      tx.objectStore(STORE_IMPORTS).put({ ...ledger, updatedAt: Date.now() });
    });
  }

  async getImportLedger(checksum: string): Promise<ImportLedger | null> {
    const db = this.require();
    const tx = db.transaction(STORE_IMPORTS, 'readonly');
    const rec = await promisify(
      tx.objectStore(STORE_IMPORTS).get(checksum) as IDBRequest<ImportLedger>,
    );
    return rec ?? null;
  }

  async clearImportLedger(checksum: string): Promise<void> {
    const db = this.require();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_IMPORTS, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(mapError(tx.error));
      tx.onerror = () => reject(mapError(tx.error));
      tx.objectStore(STORE_IMPORTS).delete(checksum);
    });
  }

  async existingOpIds(projectId: string, opIds: string[]): Promise<Set<string>> {
    const db = this.require();
    const tx = db.transaction(STORE_OPS, 'readonly');
    const store = tx.objectStore(STORE_OPS);
    const present = new Set<string>();
    await Promise.all(
      opIds.map(
        (id) =>
          new Promise<void>((resolve) => {
            const req = store.get(id);
            req.onsuccess = () => {
              const row = req.result as (Operation & { projectId: string }) | undefined;
              if (row && row.projectId === projectId) present.add(id);
              resolve();
            };
            req.onerror = () => resolve();
          }),
      ),
    );
    return present;
  }

  async putMediaBlob(record: StoredMediaBlob): Promise<void> {
    const db = this.require();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_MEDIA, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(mapError(tx.error));
      tx.onerror = () => reject(mapError(tx.error));
      tx.objectStore(STORE_MEDIA).put(record);
    });
  }

  async getMediaBlob(projectId: string, mediaId: string): Promise<StoredMediaBlob | null> {
    const db = this.require();
    const tx = db.transaction(STORE_MEDIA, 'readonly');
    const rec = await promisify(
      tx.objectStore(STORE_MEDIA).get([projectId, mediaId]) as IDBRequest<StoredMediaBlob>,
    );
    return rec ?? null;
  }

  async deleteProject(projectId: string): Promise<void> {
    const db = this.require();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_PROJECTS, STORE_OPS, STORE_MEDIA], 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(mapError(tx.error));
      tx.onerror = () => reject(mapError(tx.error));
      tx.objectStore(STORE_PROJECTS).delete(projectId);
      // Delete all ops for the project via the index cursor.
      const idx = tx.objectStore(STORE_OPS).index('byProject');
      const cursorReq = idx.openCursor(IDBKeyRange.only(projectId));
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
      // Delete media via a range over the compound key prefix.
      const mediaStore = tx.objectStore(STORE_MEDIA);
      const mediaCursor = mediaStore.openCursor(
        IDBKeyRange.bound([projectId], [projectId, []]),
      );
      mediaCursor.onsuccess = () => {
        const cursor = mediaCursor.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    });
  }

  async estimate(): Promise<{ usage: number; quota: number } | null> {
    const nav = (globalThis as { navigator?: Navigator }).navigator;
    if (nav?.storage?.estimate) {
      const e = await nav.storage.estimate();
      return { usage: e.usage ?? 0, quota: e.quota ?? 0 };
    }
    return null;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}

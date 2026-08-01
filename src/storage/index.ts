import { IndexedDbAdapter } from './IndexedDbAdapter';
import { MemoryAdapter } from './MemoryAdapter';
import type { StorageAdapter } from './StorageAdapter';

export * from './StorageAdapter';
export { IndexedDbAdapter } from './IndexedDbAdapter';
export { MemoryAdapter } from './MemoryAdapter';
export { FaultyStorageAdapter } from './FaultyStorageAdapter';

/**
 * Picks the best available adapter for the current environment. IndexedDB is
 * preferred (durable); we fall back to memory only when it is entirely
 * unavailable (e.g. a locked-down embed), which lets the app still run for the
 * session while the UI surfaces the "not durable" caveat.
 */
export function createDefaultAdapter(): { adapter: StorageAdapter; durable: boolean } {
  const hasIdb = typeof globalThis.indexedDB !== 'undefined';
  if (hasIdb) {
    return { adapter: new IndexedDbAdapter(), durable: true };
  }
  return { adapter: new MemoryAdapter(), durable: false };
}

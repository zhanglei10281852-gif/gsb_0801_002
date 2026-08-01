import 'fake-indexeddb/auto';

// jsdom lacks structuredClone in some versions; provide a shim so IndexedDB's
// value cloning behaves. Also make crypto.randomUUID available if missing.
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = (v: unknown) => JSON.parse(JSON.stringify(v));
}

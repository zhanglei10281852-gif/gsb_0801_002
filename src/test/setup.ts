import '@testing-library/jest-dom/vitest';

// jsdom 未实现 structuredClone（旧版），Node 18+ 已内置，这里保底。
if (typeof globalThis.structuredClone !== 'function') {
  globalThis.structuredClone = <T>(value: T): T =>
    typeof value === 'undefined' ? value : JSON.parse(JSON.stringify(value));
}

// jsdom 未实现 HTMLMediaElement 的播放/seek 相关，测试中不依赖真实播放。

// jsdom 未实现 URL.createObjectURL / revokeObjectURL
if (typeof URL.createObjectURL !== 'function') {
  URL.createObjectURL = () => 'blob:mock-url';
}
if (typeof URL.revokeObjectURL !== 'function') {
  URL.revokeObjectURL = () => {};
}

// 部分 Node 版本下 BroadcastChannel 在 jsdom 中不可用，保底 no-op
if (typeof (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel === 'undefined') {
  (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = class {
    postMessage() {}
    close() {}
    set onmessage(_: unknown) {}
  };
}


import "@testing-library/jest-dom/vitest";

// jsdom 未实现 structuredClone（旧版），Node 18+ 已内置，这里保底。
if (typeof globalThis.structuredClone !== "function") {
  globalThis.structuredClone = <T>(value: T): T =>
    typeof value === "undefined" ? value : JSON.parse(JSON.stringify(value));
}

// jsdom 未实现 HTMLMediaElement 的播放/seek 相关，测试中不依赖真实播放。

// jsdom 未实现 URL.createObjectURL / revokeObjectURL
if (typeof URL.createObjectURL !== "function") {
  URL.createObjectURL = () => "blob:mock-url";
}
if (typeof URL.revokeObjectURL !== "function") {
  URL.revokeObjectURL = () => {};
}

// jsdom 的 Blob/File 可能缺少 text()/arrayBuffer()（包解析与指纹计算需要）
function readBlobAs(
  blob: Blob,
  as: "text" | "arrayBuffer",
): Promise<string | ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string | ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    if (as === "text") reader.readAsText(blob);
    else reader.readAsArrayBuffer(blob);
  });
}

if (typeof Blob !== "undefined" && typeof Blob.prototype.text !== "function") {
  Blob.prototype.text = function text(this: Blob): Promise<string> {
    return readBlobAs(this, "text") as Promise<string>;
  };
}
if (
  typeof Blob !== "undefined" &&
  typeof Blob.prototype.arrayBuffer !== "function"
) {
  Blob.prototype.arrayBuffer = function arrayBuffer(
    this: Blob,
  ): Promise<ArrayBuffer> {
    return readBlobAs(this, "arrayBuffer") as Promise<ArrayBuffer>;
  };
}

// Node 18+ 全局 Web Crypto（jsdom 可能不暴露 crypto.subtle）
if (typeof crypto === "undefined" || !(crypto as { subtle?: unknown }).subtle) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const nodeCrypto = require("node:crypto") as typeof import("crypto");
  (globalThis as { crypto?: Crypto }).crypto = nodeCrypto.webcrypto as Crypto;
}

// 部分 Node 版本下 BroadcastChannel 在 jsdom 中不可用，保底 no-op
if (
  typeof (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel ===
  "undefined"
) {
  (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = class {
    postMessage() {}
    close() {}
    set onmessage(_: unknown) {}
  };
}

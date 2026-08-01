/** SHA-256 与规范化 JSON：审阅包完整性校验与媒体指纹。 */

/** 递归按键名排序后序列化，保证同一内容在任何机器上得到字节级一致的文本。 */
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return Object.fromEntries(entries.map(([k, v]) => [k, sortDeep(v)]));
  }
  return value;
}

export async function sha256HexOfText(text: string): Promise<string> {
  return sha256HexOfBuffer(new TextEncoder().encode(text).buffer as ArrayBuffer);
}

export async function sha256HexOfBlob(blob: Blob): Promise<string> {
  return sha256HexOfBuffer(await blob.arrayBuffer());
}

async function sha256HexOfBuffer(buf: ArrayBuffer): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

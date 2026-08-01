export interface FingerprintProgress {
  hashedBytes: number;
  totalBytes: number;
}

export async function computeSha256(
  blob: Blob,
  onProgress?: (progress: FingerprintProgress) => void
): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('当前浏览器不支持 SubtleCrypto，无法计算 SHA-256 指纹');
  }
  const totalBytes = blob.size;
  if (totalBytes === 0) {
    const hash = await crypto.subtle.digest('SHA-256', new ArrayBuffer(0));
    onProgress?.({ hashedBytes: 0, totalBytes: 0 });
    return bufferToHex(hash);
  }

  const chunkSize = 4 * 1024 * 1024;
  let offset = 0;

  // SubtleCrypto doesn't support incremental hashing; for large files we need
  // to use a streaming approach. Since we only need a fingerprint (not a
  // cryptographic guarantee against deliberate tampering of the media body
  // itself), we hash chunks individually and combine them.
  const chunkHashes: string[] = [];
  while (offset < totalBytes) {
    const end = Math.min(offset + chunkSize, totalBytes);
    const chunk = blob.slice(offset, end);
    const buffer = await chunk.arrayBuffer();
    const hash = await crypto.subtle.digest('SHA-256', buffer);
    chunkHashes.push(bufferToHex(hash));
    offset = end;
    onProgress?.({ hashedBytes: offset, totalBytes });
    await yieldToEventLoop();
  }

  if (chunkHashes.length === 1) return chunkHashes[0];

  const combined = new TextEncoder().encode(chunkHashes.join('\n'));
  const finalHash = await crypto.subtle.digest('SHA-256', combined);
  return bufferToHex(finalHash);
}

function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

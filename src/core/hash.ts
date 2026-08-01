/**
 * Deterministic hashing helpers.
 * -----------------------------------------------------------------------------
 * A review package must be *verifiable*: any receiving machine has to be able to
 * recompute a checksum over the exact same bytes the sender hashed, with no
 * dependence on object key order, whitespace, or JS engine quirks. So we:
 *
 *   1. canonicalize a value to a stable JSON string (sorted keys, no insignificant
 *      whitespace), and
 *   2. hash that string with FNV-1a (a small, dependency-free, deterministic
 *      hash). We are guarding against accidental corruption / truncation during
 *      an offline sneakernet transfer, NOT against a malicious adversary, so a
 *      fast non-cryptographic checksum is the right tool and keeps us free of
 *      any remote/native crypto dependency.
 *
 * Media fingerprints reuse the same primitive over the media bytes so a receiver
 * can tell whether the local file they re-attach is the same source the notes
 * were authored against.
 */

/** Canonical JSON: object keys sorted recursively; arrays keep their order. */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) {
      out[key] = sortValue(src[key]);
    }
    return out;
  }
  return value;
}

/**
 * FNV-1a over a UTF-8 string, returned as a fixed 16-hex-char string (64-bit).
 * Implemented with BigInt so it is exact and identical on every engine — the
 * same discipline the micros time base uses.
 */
export function fnv1a64Hex(input: string): string {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK = 0xffffffffffffffffn;
  let hash = FNV_OFFSET;
  const bytes = utf8Bytes(input);
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV_PRIME) & MASK;
  }
  return hash.toString(16).padStart(16, '0');
}

/** FNV-1a over raw bytes (for media fingerprints). */
export function fnv1a64HexBytes(bytes: Uint8Array): string {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK = 0xffffffffffffffffn;
  let hash = FNV_OFFSET;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV_PRIME) & MASK;
  }
  return hash.toString(16).padStart(16, '0');
}

/** Hash of the canonical form of a value. */
export function hashValue(value: unknown): string {
  return fnv1a64Hex(canonicalize(value));
}

function utf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input);
  }
  // Fallback for exotic embeds without TextEncoder.
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const hi = code;
      const lo = input.charCodeAt(++i);
      code = 0x10000 + ((hi - 0xd800) << 10) + (lo - 0xdc00);
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/**
 * Fingerprint a media file's bytes. Streams the blob in chunks so large media
 * never has to be fully materialized in memory at once. Returns a stable digest
 * plus the byte length, which together are a strong "same source?" signal.
 */
export async function fingerprintBlob(
  blob: Blob,
  chunkSize = 8 * 1024 * 1024,
): Promise<{ hash: string; size: number }> {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK = 0xffffffffffffffffn;
  let hash = FNV_OFFSET;
  let offset = 0;
  while (offset < blob.size) {
    const slice = blob.slice(offset, Math.min(offset + chunkSize, blob.size));
    const buf = new Uint8Array(await slice.arrayBuffer());
    for (let i = 0; i < buf.length; i += 1) {
      hash ^= BigInt(buf[i]);
      hash = (hash * FNV_PRIME) & MASK;
    }
    offset += chunkSize;
  }
  return { hash: hash.toString(16).padStart(16, '0'), size: blob.size };
}

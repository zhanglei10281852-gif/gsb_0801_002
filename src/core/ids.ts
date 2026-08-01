/**
 * Stable id allocation
 * -----------------------------------------------------------------------------
 * Annotation ids must be unique for the life of a project AND must never be
 * reused, even after deletion, and even across concurrently-editing windows.
 *
 * We compose ids from the authoring window/session id plus a per-session
 * counter: `${origin}-${counter}`. Because `origin` is unique per window
 * (crypto.randomUUID at boot), two windows can mint ids in parallel without
 * ever colliding, and a monotonically increasing counter guarantees no reuse
 * within a session. Deleted ids are tombstoned in the log, so replay never
 * re-mints them either.
 */

export function newId(): string {
  // Prefer the platform RNG; fall back only if unavailable (older embeds).
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  // RFC4122-ish fallback using getRandomValues when present.
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0'));
    return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex
      .slice(6, 8)
      .join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
  }
  // Last-resort (non-crypto) fallback; still unique enough with time + random.
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Allocates annotation ids that are unique per (origin) session and never
 * reused. The counter only ever moves forward, so ids are stable and unique.
 */
export class IdAllocator {
  private counter = 0;

  constructor(private readonly origin: string) {}

  /** Restore the counter high-water mark after replaying existing ops. */
  observe(existingId: string): void {
    const prefix = `${this.origin}-`;
    if (existingId.startsWith(prefix)) {
      const n = Number.parseInt(existingId.slice(prefix.length), 10);
      if (Number.isFinite(n) && n >= this.counter) {
        this.counter = n + 1;
      }
    }
  }

  next(): string {
    const id = `${this.origin}-${this.counter}`;
    this.counter += 1;
    return id;
  }
}

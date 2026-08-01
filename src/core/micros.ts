/**
 * Time domain: micros
 * -----------------------------------------------------------------------------
 * Every persistable media time point is an INTEGER number of microseconds,
 * serialized as a decimal string (e.g. "1500000" === 1.5s). We use `string`
 * as the wire/storage form and `bigint` for arithmetic so there is never any
 * floating-point drift, and the round-trip string -> value -> string is exact.
 *
 * The HTML media element only speaks seconds as a float64, so conversions to/
 * from seconds are explicitly lossy and named as such. Persisted values are
 * ALWAYS derived from the canonical string form, never re-derived from the
 * float seconds, so playback jitter can never corrupt stored timestamps.
 */

/** Canonical persisted representation: a decimal-string integer of microseconds. */
export type Micros = string;

const MICROS_PER_SECOND = 1_000_000n;
const DECIMAL_INTEGER = /^-?(?:0|[1-9]\d*)$/;

/** Thrown when a value is not a valid canonical micros string. */
export class InvalidMicrosError extends Error {
  constructor(value: unknown) {
    // Use String() rather than JSON.stringify so a BigInt (or other
    // non-serializable) input can't throw while we build the message.
    super(`Invalid micros value: ${String(value)} (expected a decimal integer string)`);
    this.name = 'InvalidMicrosError';
  }
}

/**
 * Validate + normalize an untrusted value into a canonical Micros string.
 * Accepts strings only (bigint/number are rejected to keep the storage
 * boundary strict and to force callers through the explicit constructors).
 */
export function parseMicros(value: unknown): Micros {
  if (typeof value !== 'string' || !DECIMAL_INTEGER.test(value)) {
    throw new InvalidMicrosError(value);
  }
  // Normalize "-0" -> "0". Leading zeros are already rejected by the regex.
  const asBig = BigInt(value);
  return asBig.toString();
}

/** True if `value` is a well-formed canonical micros string. */
export function isMicros(value: unknown): value is Micros {
  if (typeof value !== 'string' || !DECIMAL_INTEGER.test(value)) return false;
  return BigInt(value).toString() === value;
}

/** Build a Micros from a bigint. */
export function fromBigInt(value: bigint): Micros {
  return value.toString();
}

/** Build a Micros from an integer number of microseconds (must be a safe integer). */
export function fromMicroNumber(value: number): Micros {
  if (!Number.isInteger(value)) {
    throw new InvalidMicrosError(value);
  }
  return BigInt(value).toString();
}

/** Get the underlying bigint for arithmetic. Validates on the way in. */
export function toBigInt(value: Micros): bigint {
  return BigInt(parseMicros(value));
}

/**
 * Convert seconds (as reported by a media element) to canonical micros.
 * This is the only place float seconds cross into the integer domain; we round
 * to the nearest microsecond so a scrub position maps deterministically.
 */
export function fromSeconds(seconds: number): Micros {
  if (!Number.isFinite(seconds)) throw new InvalidMicrosError(seconds);
  return BigInt(Math.round(seconds * 1_000_000)).toString();
}

/** Convert canonical micros to float seconds for feeding a media element. Lossy by nature. */
export function toSeconds(value: Micros): number {
  const big = toBigInt(value);
  const whole = big / MICROS_PER_SECOND;
  const frac = big % MICROS_PER_SECOND;
  return Number(whole) + Number(frac) / 1_000_000;
}

/** Compare two micros values. Returns -1, 0, or 1. */
export function compare(a: Micros, b: Micros): -1 | 0 | 1 {
  const x = toBigInt(a);
  const y = toBigInt(b);
  if (x < y) return -1;
  if (x > y) return 1;
  return 0;
}

export function lt(a: Micros, b: Micros): boolean {
  return compare(a, b) < 0;
}
export function lte(a: Micros, b: Micros): boolean {
  return compare(a, b) <= 0;
}
export function gt(a: Micros, b: Micros): boolean {
  return compare(a, b) > 0;
}
export function gte(a: Micros, b: Micros): boolean {
  return compare(a, b) >= 0;
}
export function eq(a: Micros, b: Micros): boolean {
  return compare(a, b) === 0;
}

/** Add two micros values. */
export function add(a: Micros, b: Micros): Micros {
  return (toBigInt(a) + toBigInt(b)).toString();
}

/** Subtract b from a. */
export function subtract(a: Micros, b: Micros): Micros {
  return (toBigInt(a) - toBigInt(b)).toString();
}

/** Duration of a region [start, end], always >= 0 if end >= start. */
export function duration(start: Micros, end: Micros): Micros {
  return subtract(end, start);
}

/** Clamp `value` into the inclusive range [min, max]. */
export function clamp(value: Micros, min: Micros, max: Micros): Micros {
  if (lt(value, min)) return parseMicros(min);
  if (gt(value, max)) return parseMicros(max);
  return parseMicros(value);
}

/** The zero point. */
export const ZERO: Micros = '0';

/**
 * Human-readable clock string HH:MM:SS.mmm (millisecond precision for display
 * only — never persisted). Uses integer math on the bigint so display never
 * disagrees with the stored value due to float rounding.
 */
export function formatClock(value: Micros): string {
  const total = toBigInt(value);
  const sign = total < 0n ? '-' : '';
  const abs = total < 0n ? -total : total;
  const totalMillis = abs / 1000n;
  const millis = totalMillis % 1000n;
  const totalSeconds = totalMillis / 1000n;
  const seconds = totalSeconds % 60n;
  const totalMinutes = totalSeconds / 60n;
  const minutes = totalMinutes % 60n;
  const hours = totalMinutes / 60n;
  const pad = (n: bigint, width: number) => n.toString().padStart(width, '0');
  return `${sign}${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(millis, 3)}`;
}

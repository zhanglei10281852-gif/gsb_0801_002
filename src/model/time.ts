export type MicrosecondString = string & {
  readonly __brand: unique symbol;
};

const MICROSECONDS_PER_SECOND = 1_000_000n;

export function isMicrosecondString(value: unknown): value is MicrosecondString {
  return typeof value === 'string' && /^\d+$/.test(value);
}

export function asMicrosecondString(value: string): MicrosecondString {
  if (!isMicrosecondString(value)) {
    throw new Error(`非法微秒时间值: ${String(value)}`);
  }
  return value;
}

export function microsecondsFromSeconds(seconds: number): MicrosecondString {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error('秒数必须是有限非负数');
  }
  const integerSeconds = Math.trunc(seconds);
  const fractional = seconds - integerSeconds;
  const integerPart = BigInt(integerSeconds) * MICROSECONDS_PER_SECOND;
  const fractionalPart = BigInt(Math.round(fractional * Number(MICROSECONDS_PER_SECOND)));
  return (integerPart + fractionalPart).toString() as MicrosecondString;
}

export function microsecondsToSeconds(value: MicrosecondString): number {
  const big = BigInt(asMicrosecondString(value));
  const integer = Number(big / MICROSECONDS_PER_SECOND);
  const remainder = Number(big % MICROSECONDS_PER_SECOND);
  return integer + remainder / Number(MICROSECONDS_PER_SECOND);
}

export function compareMicroseconds(a: MicrosecondString, b: MicrosecondString): number {
  const left = BigInt(asMicrosecondString(a));
  const right = BigInt(asMicrosecondString(b));
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function maxMicroseconds(a: MicrosecondString, b: MicrosecondString): MicrosecondString {
  return compareMicroseconds(a, b) >= 0 ? a : b;
}

export function formatMicroseconds(value: MicrosecondString): string {
  const total = BigInt(asMicrosecondString(value));
  const totalSeconds = total / MICROSECONDS_PER_SECOND;
  const micros = total % MICROSECONDS_PER_SECOND;
  const hours = totalSeconds / 3600n;
  const minutes = (totalSeconds % 3600n) / 60n;
  const seconds = totalSeconds % 60n;
  const hh = hours.toString().padStart(2, '0');
  const mm = minutes.toString().padStart(2, '0');
  const ss = seconds.toString().padStart(2, '0');
  const us = micros.toString().padStart(6, '0');
  return `${hh}:${mm}:${ss}.${us}`;
}

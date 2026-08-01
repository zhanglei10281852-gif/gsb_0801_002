import type { Microseconds } from '../types';

const MICROS_PER_SEC = 1_000_000n;
const MICROS_PER_MIN = 60n * MICROS_PER_SEC;
const MICROS_PER_HOUR = 60n * MICROS_PER_MIN;

/** 将任意安全整数/字符串/BigInt 规范化为十进制字符串微秒 */
export function toUs(value: bigint | number | string): Microseconds {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`无效的微秒数值: ${value}`);
    }
    return BigInt(Math.trunc(value)).toString();
  }
  if (!/^\d+$/.test(value)) {
    throw new RangeError(`微秒必须为十进制整数字符串: ${value}`);
  }
  return BigInt(value).toString();
}

export function usToBigInt(us: Microseconds): bigint {
  return BigInt(us);
}

/** 秒（浮点数，来自 HTMLMediaElement.currentTime）-> 微秒整数字符串 */
export function secondsToUs(seconds: number): Microseconds {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError(`无效的秒数: ${seconds}`);
  }
  return BigInt(Math.round(seconds * 1_000_000)).toString();
}

/** 微秒整数字符串 -> 秒（number），用于设置 HTMLMediaElement.currentTime */
export function usToSeconds(us: Microseconds): number {
  const total = usToBigInt(us);
  const whole = total / MICROS_PER_SEC;
  const frac = total % MICROS_PER_SEC;
  return Number(whole) + Number(frac) / 1_000_000;
}

/** 比较两个微秒字符串；返回 a-b 的符号 */
export function compareUs(a: Microseconds, b: Microseconds): number {
  const ba = usToBigInt(a);
  const bb = usToBigInt(b);
  if (ba < bb) return -1;
  if (ba > bb) return 1;
  return 0;
}

export function maxUs(a: Microseconds, b: Microseconds): Microseconds {
  return compareUs(a, b) >= 0 ? a : b;
}

export function minUs(a: Microseconds, b: Microseconds): Microseconds {
  return compareUs(a, b) <= 0 ? a : b;
}

export function addUs(a: Microseconds, b: Microseconds): Microseconds {
  return (usToBigInt(a) + usToBigInt(b)).toString();
}

export function subUs(a: Microseconds, b: Microseconds): Microseconds {
  const result = usToBigInt(a) - usToBigInt(b);
  if (result < 0n) throw new RangeError('微秒减法结果为负');
  return result.toString();
}

/** 将微秒格式化为 HH:MM:SS.ffffff（不足一小时则省略小时） */
export function formatTimecode(us: Microseconds): string {
  let remaining = usToBigInt(us);
  const hours = remaining / MICROS_PER_HOUR;
  remaining %= MICROS_PER_HOUR;
  const minutes = remaining / MICROS_PER_MIN;
  remaining %= MICROS_PER_MIN;
  const seconds = remaining / MICROS_PER_SEC;
  const micros = remaining % MICROS_PER_SEC;

  const pad = (n: bigint, width: number) => n.toString().padStart(width, '0');
  const base = `${pad(minutes, 2)}:${pad(seconds, 2)}`;
  const frac = pad(micros, 6);
  if (hours > 0n) return `${pad(hours, 2)}:${base}.${frac}`;
  return `${base}.${frac}`;
}

/** 区间是否包含某个时间点（闭区间） */
export function rangeContains(startUs: Microseconds, endUs: Microseconds, pointUs: Microseconds): boolean {
  return compareUs(pointUs, startUs) >= 0 && compareUs(pointUs, endUs) <= 0;
}

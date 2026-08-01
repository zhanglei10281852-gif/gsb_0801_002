/**
 * 微秒时间工具。
 *
 * 数据边界：所有需要持久化的媒体时间点一律使用「十进制字符串表示的整数微秒」。
 * 内部运算使用 BigInt，绝不经过浮点，保证精度不随数值增大而丢失。
 * 仅在最后一刻（喂给 HTMLMediaElement / 渲染刻度）才转换为 number 秒。
 */

/** 整数微秒的十进制字符串，例如 "3600123456"。不允许负值。 */
export type Micros = string;

const US_PER_SECOND = 1_000_000n;

export function isMicros(value: unknown): value is Micros {
  return typeof value === 'string' && /^\d+$/.test(value);
}

export function toBigIntUs(us: Micros): bigint {
  if (!isMicros(us)) throw new Error(`invalid micros: ${JSON.stringify(us)}`);
  return BigInt(us);
}

export function fromBigIntUs(value: bigint): Micros {
  if (value < 0n) throw new Error('micros must be non-negative');
  return value.toString(10);
}

/**
 * 把媒体元素给出的浮点秒转换为整数微秒字符串。
 * 先四舍五入到微秒再转 BigInt，避免浮点表示误差（如 0.1*1e6=100000.00000000001）渗入存储层。
 */
export function secondsToUs(seconds: number): Micros {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new Error(`invalid seconds: ${seconds}`);
  }
  return fromBigIntUs(BigInt(Math.round(seconds * 1_000_000)));
}

/** 仅供播放/渲染使用：微秒字符串 -> 浮点秒。 */
export function usToSeconds(us: Micros): number {
  return Number(toBigIntUs(us)) / 1_000_000;
}

export function addUs(a: Micros, b: Micros): Micros {
  return fromBigIntUs(toBigIntUs(a) + toBigIntUs(b));
}

export function subUs(a: Micros, b: Micros): Micros {
  return fromBigIntUs(toBigIntUs(a) - toBigIntUs(b));
}

export function cmpUs(a: Micros, b: Micros): number {
  const x = toBigIntUs(a);
  const y = toBigIntUs(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function minUs(a: Micros, b: Micros): Micros {
  return cmpUs(a, b) <= 0 ? a : b;
}

export function maxUs(a: Micros, b: Micros): Micros {
  return cmpUs(a, b) >= 0 ? a : b;
}

export function clampUs(value: Micros, lo: Micros, hi: Micros): Micros {
  return minUs(maxUs(value, lo), hi);
}

export const ZERO_US: Micros = '0';

/** "hh:mm:ss.ffffff"，供时间线与批注列表展示。 */
export function formatUs(us: Micros): string {
  const total = toBigIntUs(us);
  const seconds = total / US_PER_SECOND;
  const micros = total % US_PER_SECOND;
  const hh = seconds / 3600n;
  const mm = (seconds % 3600n) / 60n;
  const ss = seconds % 60n;
  const pad = (v: bigint, n: number) => v.toString().padStart(n, '0');
  return `${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)}.${pad(micros, 6)}`;
}

/** 解析 "hh:mm:ss.ffffff" / "mm:ss" / "ss.ffffff" 等输入，返回整数微秒。 */
export function parseTimecode(input: string): Micros {
  const trimmed = input.trim();
  const m = /^(?:(?:(\d+):)?(\d{1,2}):)?(\d{1,2})(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (!m) throw new Error(`无法解析时间码: ${input}`);
  const hh = BigInt(m[1] ?? '0');
  const mm = BigInt(m[2] ?? '0');
  const ss = BigInt(m[3]);
  const frac = (m[4] ?? '').padEnd(6, '0');
  const total = ((hh * 60n + mm) * 60n + ss) * US_PER_SECOND + BigInt(frac);
  return fromBigIntUs(total);
}

/** 当前墙钟时间的整数微秒（用于 updatedAt 元数据，非媒体时间）。 */
export function wallClockNowUs(): Micros {
  return fromBigIntUs(BigInt(Date.now()) * 1000n);
}

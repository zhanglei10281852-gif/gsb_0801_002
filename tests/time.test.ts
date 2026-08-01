/** 时间精度测试：所有持久化时间点必须是十进制字符串表示的整数微秒。 */

import { describe, expect, it } from 'vitest';
import {
  addUs,
  clampUs,
  cmpUs,
  formatUs,
  fromBigIntUs,
  isMicros,
  maxUs,
  minUs,
  parseTimecode,
  secondsToUs,
  subUs,
  toBigIntUs,
  usToSeconds,
  ZERO_US,
} from '../src/lib/time';

describe('微秒时间', () => {
  it('浮点秒 → 整数微秒字符串，不引入浮点误差', () => {
    expect(secondsToUs(0.1)).toBe('100000'); // 0.1*1e6 在浮点下是 100000.00000000001
    expect(secondsToUs(3600.123456)).toBe('3600123456');
    expect(secondsToUs(0)).toBe('0');
    expect(secondsToUs(1.000001)).toBe('1000001');
  });

  it('拒绝非法输入', () => {
    expect(() => secondsToUs(-1)).toThrow();
    expect(() => secondsToUs(Number.NaN)).toThrow();
    expect(() => secondsToUs(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => fromBigIntUs(-5n)).toThrow();
    expect(isMicros('123')).toBe(true);
    expect(isMicros('-1')).toBe(false);
    expect(isMicros('1.5')).toBe(false);
    expect(isMicros('abc')).toBe(false);
  });

  it('往返转换保持精确', () => {
    const values = ['1', '999999', '1000000', '3600123456', '123456789012345'];
    for (const v of values) {
      expect(usToSeconds(v)).toBeCloseTo(Number(toBigIntUs(v)) / 1e6, 9);
    }
  });

  it('超出 32 位范围的运算仍然精确（BigInt 路径）', () => {
    // 超过 2^32 微秒（约 71 分钟）与超过 Number.MAX_SAFE_INTEGER 量级的比较
    const a: string = '9007199254740991'; // 2^53 - 1 微秒
    const b: string = '9007199254740992';
    expect(cmpUs(a, b)).toBe(-1); // 用 number 无法区分这两个值
    expect(subUs(b, a)).toBe('1');
    expect(addUs('3599999999', '2')).toBe('3600000001');
  });

  it('时间码格式化与解析互为逆运算', () => {
    expect(formatUs('3600123456')).toBe('01:00:00.123456');
    expect(formatUs(ZERO_US)).toBe('00:00:00.000000');
    expect(parseTimecode('01:00:00.123456')).toBe('3600123456');
    expect(parseTimecode('00:00:00.000001')).toBe('1');
    // 用户简写形式
    expect(parseTimecode('1:23')).toBe('83000000'); // mm:ss
    expect(parseTimecode('90')).toBe('90000000'); // 纯秒
    expect(parseTimecode('0.5')).toBe('500000'); // 不足 6 位小数右补零
    // 完整往返
    const samples = ['3723000123', '59', '86399999999'];
    for (const s of samples) {
      expect(parseTimecode(formatUs(s))).toBe(s);
    }
  });

  it('比较与夹取', () => {
    expect(minUs('5', '10')).toBe('5');
    expect(maxUs('5', '10')).toBe('10');
    expect(clampUs('20', '10', '15')).toBe('15');
    expect(clampUs('5', '10', '15')).toBe('10');
    expect(clampUs('12', '10', '15')).toBe('12');
  });
});

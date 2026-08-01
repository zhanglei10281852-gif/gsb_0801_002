import { describe, it, expect } from 'vitest';
import {
  addUs,
  compareUs,
  formatTimecode,
  rangeContains,
  secondsToUs,
  subUs,
  toUs,
  usToBigInt,
  usToSeconds,
} from './time';

describe('时间微秒精度', () => {
  it('所有时间点以十进制字符串整数表示，不使用浮点', () => {
    expect(toUs(123456789012345n)).toBe('123456789012345');
    expect(toUs('000123')).toBe('123');
    expect(toUs(42)).toBe('42');
  });

  it('拒绝非十进制整数输入，避免浮点污染', () => {
    expect(() => toUs('12.5')).toThrow();
    expect(() => toUs('-1')).toThrow();
    expect(() => toUs('abc')).toThrow();
    expect(() => secondsToUs(NaN)).toThrow();
    expect(() => secondsToUs(-1)).toThrow();
  });

  it('秒 <-> 微秒往返不丢失整数微秒精度', () => {
    const samples = [
      '0',
      '1',
      '999999',
      '1000000',
      '1000001',
      '3600000000', // 1 小时
      '7200500000', // 2 小时 0.5 秒
      '1234567890123',
    ];
    for (const us of samples) {
      const sec = usToSeconds(us);
      const back = secondsToUs(sec);
      expect(back).toBe(us);
    }
  });

  it('处理超过 Number.MAX_SAFE_INTEGER 的微秒值而不损失精度', () => {
    // 约 285 小时，远超 JS 安全整数秒的范围
    const huge = '9007199254740993'; // Number.MAX_SAFE_INTEGER + 2
    expect(usToBigInt(huge).toString()).toBe(huge);
    const sum = addUs(huge, '1000000');
    expect(sum).toBe('9007199255740993');
    expect(subUs(sum, '1000000')).toBe(huge);
    expect(compareUs(sum, huge)).toBe(1);
  });

  it('时间码格式化正确处理时、分、秒、微秒', () => {
    expect(formatTimecode('0')).toBe('00:00.000000');
    expect(formatTimecode('1000000')).toBe('00:01.000000');
    expect(formatTimecode('3661500000')).toBe('01:01:01.500000');
    expect(formatTimecode('123456')).toBe('00:00.123456');
  });

  it('区间包含判定使用微秒 BigInt 比较', () => {
    expect(rangeContains('1000000', '5000000', '3000000')).toBe(true);
    expect(rangeContains('1000000', '5000000', '1000000')).toBe(true);
    expect(rangeContains('1000000', '5000000', '5000000')).toBe(true);
    expect(rangeContains('1000000', '5000000', '5000001')).toBe(false);
  });

  it('微秒转秒保留亚毫秒精度', () => {
    expect(usToSeconds('1234')).toBeCloseTo(0.001234, 10);
    expect(usToSeconds('1000001')).toBeCloseTo(1.000001, 10);
  });
});

import { describe, it, expect } from 'vitest';
import {
  parseMicros,
  isMicros,
  fromSeconds,
  toSeconds,
  compare,
  add,
  subtract,
  clamp,
  formatClock,
  InvalidMicrosError,
  fromBigInt,
} from '../src/core/micros';

/**
 * Time precision: persisted media time points are decimal-string integer
 * microseconds. These tests prove exact round-trips and that we never lose
 * precision to float64 (the classic 0.1+0.2 problem), which is why we store
 * strings + use bigint arithmetic instead of Number seconds.
 */
describe('micros time domain', () => {
  it('round-trips a canonical string exactly', () => {
    for (const v of ['0', '1', '1500000', '999999999999999999999']) {
      expect(parseMicros(v)).toBe(v);
    }
  });

  it('rejects non-integer / malformed values', () => {
    for (const bad of ['1.5', '01', '', 'abc', '1e6', ' 1', '1 ', 1, 1n, null, undefined]) {
      expect(() => parseMicros(bad as unknown)).toThrow(InvalidMicrosError);
      expect(isMicros(bad as unknown)).toBe(false);
    }
  });

  it('normalizes negative zero', () => {
    expect(parseMicros('-0')).toBe('0');
  });

  it('preserves precision beyond float64 safe integer range', () => {
    // 2^53 + 1 microseconds cannot be represented exactly by a JS number, but
    // must survive as a string.
    const huge = (BigInt(Number.MAX_SAFE_INTEGER) + 5n).toString();
    expect(parseMicros(huge)).toBe(huge);
    // add is exact even past the float safe range.
    expect(add(huge, '1')).toBe((BigInt(huge) + 1n).toString());
  });

  it('does not accumulate float error across arithmetic', () => {
    // 0.1s + 0.2s should equal exactly 0.3s in micros (300000), unlike floats.
    const a = fromSeconds(0.1); // 100000
    const b = fromSeconds(0.2); // 200000
    expect(add(a, b)).toBe('300000');
    expect(subtract('300000', a)).toBe('200000');
  });

  it('fromSeconds rounds to the nearest microsecond deterministically', () => {
    expect(fromSeconds(1.2345678)).toBe('1234568'); // rounds .8 up
    expect(fromSeconds(0)).toBe('0');
  });

  it('toSeconds is a usable (lossy) inverse for playback', () => {
    expect(toSeconds('1500000')).toBeCloseTo(1.5, 9);
    expect(toSeconds('0')).toBe(0);
  });

  it('compares by numeric value, not lexicographically', () => {
    // Lexicographic would put "10" before "9"; numeric must not.
    expect(compare('9', '10')).toBe(-1);
    expect(compare('100', '20')).toBe(1);
    expect(compare('42', '42')).toBe(0);
  });

  it('clamps into an inclusive range', () => {
    expect(clamp('50', '0', '100')).toBe('50');
    expect(clamp('-5', '0', '100')).toBe('0');
    expect(clamp('150', '0', '100')).toBe('100');
  });

  it('formats a clock string from exact integer math', () => {
    expect(formatClock('0')).toBe('00:00:00.000');
    expect(formatClock('1500000')).toBe('00:00:01.500');
    expect(formatClock(fromBigInt(3_661_500_000n))).toBe('01:01:01.500');
  });
});

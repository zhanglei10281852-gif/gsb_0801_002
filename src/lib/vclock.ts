/**
 * 向量时钟。
 *
 * 用于跨窗口、跨机器（导入审阅包后）的因果关系判定。
 * key 为产生事件的实例 ID，value 为该实例已产生的事件序号。
 * 事件 A happens-before B 当且仅当 clock(A) 的每个分量都 <= clock(B)。
 * 两者互不为 happened-before 时即为并发（可能冲突）。
 */
export type VectorClock = Record<string, number>;

export function emptyClock(): VectorClock {
  return {};
}

/** 深拷贝一个向量时钟 */
export function cloneClock(c: VectorClock): VectorClock {
  return { ...c };
}

/** 分量取最大，返回新对象 */
export function mergeClocks(a: VectorClock, b: VectorClock): VectorClock {
  const out: VectorClock = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = Math.max(out[k] ?? 0, v);
  }
  return out;
}

/** 在某实例分量上 +1，返回新对象 */
export function incrementClock(c: VectorClock, instanceId: string): VectorClock {
  return { ...c, [instanceId]: (c[instanceId] ?? 0) + 1 };
}

/** a <= b：a 的每个分量都不超过 b */
export function clockLeq(a: VectorClock, b: VectorClock): boolean {
  for (const [k, v] of Object.entries(a)) {
    if ((b[k] ?? 0) < v) return false;
  }
  return true;
}

/** a < b：a <= b 且 a != b */
export function clockLt(a: VectorClock, b: VectorClock): boolean {
  return clockLeq(a, b) && !clockLeq(b, a);
}

/** 两个时钟是否并发（互不为因果） */
export function clocksConcurrent(a: VectorClock, b: VectorClock): boolean {
  return !clockLeq(a, b) && !clockLeq(b, a);
}

export function clockEquals(a: VectorClock, b: VectorClock): boolean {
  return clockLeq(a, b) && clockLeq(b, a);
}

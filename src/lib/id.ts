/**
 * 稳定标识生成。
 *
 * 优先使用 crypto.randomUUID（现代浏览器均内置），回退到基于
 * 时间戳 + 随机数的 RFC4122 v4 风格实现，保证同一批注 ID 一旦分配
 * 就不会被另一条记录复用（UUID 的碰撞概率可忽略）。
 */
export function createStableId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return fallbackUuid();
}

function fallbackUuid(): string {
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 生成当前浏览器窗口实例 ID（每次打开页面唯一） */
export function createInstanceId(): string {
  return `win-${Date.now().toString(36)}-${createStableId().slice(0, 8)}`;
}

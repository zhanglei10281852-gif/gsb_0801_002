export function createStableId(prefix: 'project' | 'annotation' | 'operation' | 'snapshot'): string {
  if (!globalThis.crypto?.randomUUID) {
    throw new Error('当前运行环境不支持 crypto.randomUUID，无法生成稳定标识');
  }
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

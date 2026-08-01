/**
 * 组装生产环境使用的 IndexedDB 适配器。
 * UI 层只 import 本工厂与 adapter 接口，不接触任何 IDB 细节。
 */

import type { StorageAdapter, StorageEstimate } from './adapter';
import { StorageCore } from './core';
import { IdbBackend } from './idbBackend';

export function createIdbAdapter(): StorageAdapter {
  const estimate = async (): Promise<StorageEstimate | null> => {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
        const { usage = 0, quota = 0 } = await navigator.storage.estimate();
        return { usage, quota };
      }
    } catch {
      /* 某些浏览器隐私模式下会抛错，按不支持处理 */
    }
    return null;
  };
  return new StorageCore(new IdbBackend(), estimate);
}

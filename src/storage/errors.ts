/** 存储层错误类型，方便 UI 精准识别并呈现对应状态 */
export class StorageError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'StorageError';
  }
}

export class QuotaExceededStorageError extends StorageError {
  constructor(message = '浏览器本地存储空间不足', cause?: unknown) {
    super(message, cause);
    this.name = 'QuotaExceededStorageError';
  }
}

export class NotFoundStorageError extends StorageError {
  constructor(message = '记录不存在', cause?: unknown) {
    super(message, cause);
    this.name = 'NotFoundStorageError';
  }
}

/** 判断错误是否为配额不足（兼容各浏览器抛出的不同形态） */
export function isQuotaExceeded(err: unknown): boolean {
  if (err instanceof QuotaExceededStorageError) return true;
  if (err instanceof DOMException) {
    return err.name === 'QuotaExceededError' || err.code === 22;
  }
  if (err && typeof err === 'object') {
    const anyErr = err as { name?: string; code?: number };
    return anyErr.name === 'QuotaExceededError' || anyErr.code === 22;
  }
  return false;
}

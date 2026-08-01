export class StorageQuotaError extends Error {
  constructor(message = '本地存储空间不足') {
    super(message);
    this.name = 'StorageQuotaError';
  }
}

export class MediaUnavailableError extends Error {
  constructor(message = '媒体文件不可用') {
    super(message);
    this.name = 'MediaUnavailableError';
  }
}

export function isQuotaError(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === 'QuotaExceededError' || error.name === 'QuotaExceeded')
  );
}

export function normalizeStorageError(error: unknown): unknown {
  if (isQuotaError(error)) return new StorageQuotaError();
  return error;
}

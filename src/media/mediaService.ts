import { MediaUnavailableError } from '../services/errors';
import type { StoredMedia } from '../services/storage/StorageAdapter';

export type MediaPermissionState = 'ready' | 'permission' | 'unavailable';

export interface ResolvedMedia {
  url: string;
  type: string;
  name: string;
  permissionState: MediaPermissionState;
  revoke(): void;
}

export async function pickMediaFile(): Promise<{ file: File; handle?: FileSystemFileHandle } | null> {
  if (window.showOpenFilePicker) {
    const handles = await window.showOpenFilePicker({
      multiple: false,
      types: [
        {
          description: '视频或音频',
          accept: {
            'video/*': ['.mp4', '.mov', '.mkv', '.webm', '.avi'],
            'audio/*': ['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg']
          }
        }
      ]
    });
    const handle = handles[0];
    const file = await handle.getFile();
    return { file, handle };
  }
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/*,audio/*';
    input.onchange = () => {
      const file = input.files?.item(0);
      resolve(file ? { file } : null);
    };
    input.click();
  });
}

export async function resolveStoredMedia(stored: StoredMedia | null): Promise<ResolvedMedia> {
  if (!stored) throw new MediaUnavailableError('没有找到已保存的媒体引用');
  if (stored.blob) {
    return createResolvedMedia(stored.blob, stored.reference.name, stored.reference.type, 'ready');
  }
  if (stored.handle) {
    try {
      const permission = await stored.handle.queryPermission({ mode: 'read' });
      if (permission !== 'granted') {
        const requested = await stored.handle.requestPermission({ mode: 'read' });
        if (requested !== 'granted') {
          return {
            url: '',
            type: stored.reference.type,
            name: stored.reference.name,
            permissionState: 'permission',
            revoke() {}
          };
        }
      }
      const file = await stored.handle.getFile();
      return createResolvedMedia(file, file.name, file.type, 'ready');
    } catch {
      return {
        url: '',
        type: stored.reference.type,
        name: stored.reference.name,
        permissionState: 'unavailable',
        revoke() {}
      };
    }
  }
  throw new MediaUnavailableError('媒体引用既没有 Blob，也没有文件句柄');
}

function createResolvedMedia(
  blob: Blob,
  name: string,
  type: string,
  permissionState: MediaPermissionState
): ResolvedMedia {
  const url = URL.createObjectURL(blob);
  return {
    url,
    type,
    name,
    permissionState,
    revoke() {
      URL.revokeObjectURL(url);
    }
  };
}

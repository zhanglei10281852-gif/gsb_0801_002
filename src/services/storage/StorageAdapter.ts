import type { Operation, ProjectInfo } from '../../model/operations';

export type StorageEventType = 'operation' | 'media';

export interface StorageEvent {
  type: StorageEventType;
  projectId?: string;
  operation?: Operation;
}

export interface ProjectRecord {
  info: ProjectInfo;
  headIds: string[];
  operationCount: number;
  updatedAt: string;
}

export interface StoredMedia {
  blob?: Blob;
  handle?: FileSystemFileHandle;
  reference: ProjectInfo['media'];
}

export type ImportSessionState =
  | 'pending'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface ImportSession {
  id: string;
  packageId: string;
  projectId: string;
  state: ImportSessionState;
  total: number;
  applied: number;
  skipped: number;
  startedAt: string;
  updatedAt: string;
  error?: string;
}

export interface BatchImportResult {
  imported: number;
  skipped: number;
  projectId: string;
  headIds: string[];
  total: number;
}

export interface StorageAdapter {
  init(): Promise<void>;
  getClientId(): Promise<string>;
  setClientLabel(label: string): Promise<void>;
  getClientLabel(): Promise<string>;
  listProjects(): Promise<ProjectRecord[]>;
  getProject(projectId: string): Promise<ProjectRecord | null>;
  getOperations(projectId: string): Promise<Operation[]>;
  appendOperation(operation: Operation, headIds: string[]): Promise<void>;
  importOperations(
    projectId: string,
    operations: Operation[],
    onProgress?: (applied: number, total: number) => void,
    shouldContinue?: () => boolean
  ): Promise<BatchImportResult>;
  putMedia(projectId: string, media: StoredMedia): Promise<void>;
  getMedia(projectId: string): Promise<StoredMedia | null>;
  deleteMediaBlob(projectId: string): Promise<void>;
  subscribe(listener: (event: StorageEvent) => void): () => void;
}

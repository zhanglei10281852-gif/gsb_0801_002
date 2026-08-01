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

export interface StorageAdapter {
  init(): Promise<void>;
  getClientId(): Promise<string>;
  setClientLabel(label: string): Promise<void>;
  getClientLabel(): Promise<string>;
  listProjects(): Promise<ProjectRecord[]>;
  getProject(projectId: string): Promise<ProjectRecord | null>;
  getOperations(projectId: string): Promise<Operation[]>;
  appendOperation(operation: Operation, headIds: string[]): Promise<void>;
  putMedia(projectId: string, media: StoredMedia): Promise<void>;
  getMedia(projectId: string): Promise<StoredMedia | null>;
  deleteMediaBlob(projectId: string): Promise<void>;
  subscribe(listener: (event: StorageEvent) => void): () => void;
}

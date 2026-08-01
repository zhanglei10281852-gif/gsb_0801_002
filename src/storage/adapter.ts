/**
 * 统一存储适配器。
 *
 * UI 层只允许依赖本接口，绝不直接触碰 IndexedDB。
 * 替换实现（例如注入故障、换成内存后端用于测试）只需实现同一接口。
 */

import type {
  Annotation,
  Conflict,
  Op,
  OpKind,
  PlaybackState,
  Project,
  ProjectSnapshot,
} from '../lib/types';

export interface CreateProjectInput {
  name: string;
  mediaKind: Project['mediaKind'];
  mediaName: string;
  mediaSize: number;
  durationUs: Project['durationUs'];
}

export interface ApplyResult {
  applied: boolean;
  conflict: Conflict | null;
}

export interface StorageEstimate {
  usage: number;
  quota: number;
}

export interface StorageAdapter {
  /** 打开/初始化底层存储。 */
  open(): Promise<void>;
  close(): void;

  listProjects(): Promise<Project[]>;
  createProject(input: CreateProjectInput, media: Blob, tabId: string): Promise<Project>;
  deleteProject(projectId: string): Promise<void>;

  /** 载入快照前会自动执行崩溃恢复（重放 pending 操作）。 */
  loadProject(projectId: string): Promise<ProjectSnapshot>;

  /** 分配一个永不复用的批注 id。 */
  allocateAnnotationId(projectId: string): Promise<string>;

  /** 本地修改：先写 pending op，再应用。返回应用结果（可能转为冲突）。 */
  localMutate(
    projectId: string,
    tabId: string,
    kind: OpKind,
    payload: unknown,
    baseRev: number | null,
  ): Promise<{ op: Op } & ApplyResult>;

  /** 应用来自其它窗口的 op；并发时生成冲突而不是覆盖。 */
  applyRemoteOp(op: Op): Promise<ApplyResult>;

  /** 拉取 seq 之后已应用的 op，用于窗口聚焦时补齐错过的广播。 */
  appliedOpsSince(projectId: string, seq: number): Promise<Op[]>;

  resolveConflict(
    conflictId: string,
    tabId: string,
    resolution: { choice: 'local' | 'incoming' } | { choice: 'merged'; annotation: Annotation },
  ): Promise<{ op: Op } & ApplyResult>;

  savePlayback(state: PlaybackState): Promise<void>;
  getPlayback(projectId: string): Promise<PlaybackState | null>;

  getMediaBlob(projectId: string): Promise<Blob>;
  replaceMediaBlob(projectId: string, media: Blob): Promise<void>;

  /** 浏览器不支持 estimate 时返回 null。 */
  estimate(): Promise<StorageEstimate | null>;
}

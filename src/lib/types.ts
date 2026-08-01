/** 领域模型与持久化记录类型。 */

import type { Micros } from './time';

export type AnnotationStatus = 'open' | 'in-review' | 'resolved';

export const ANNOTATION_STATUSES: AnnotationStatus[] = ['open', 'in-review', 'resolved'];

export interface Annotation {
  /** 稳定标识：分配后绝不复用，即使记录被删除。 */
  id: string;
  projectId: string;
  startUs: Micros;
  endUs: Micros;
  author: string;
  status: AnnotationStatus;
  tags: string[];
  note: string;
  /** 单调递增修订号（= 最后一次修改它的 op 的 seq）。 */
  rev: number;
  updatedAtUs: Micros;
  deleted: boolean;
}

export type MediaKind = 'video' | 'audio';

export interface Project {
  id: string;
  name: string;
  mediaKind: MediaKind;
  /** 原始文件名，仅用于展示与失效后重新匹配提示。 */
  mediaName: string;
  mediaSize: number;
  durationUs: Micros;
  createdAtUs: Micros;
  updatedAtUs: Micros;
}

export type OpKind = 'annotation.put' | 'annotation.delete' | 'project.update';

/**
 * 操作记录（WAL 条目）。每次修改先落一条 pending 的 op，
 * 再在独立事务里应用并标记 applied。重开时重放 pending op，
 * 保证不会出现「半条批注」。
 */
export interface Op {
  /** 项目内单调递增序号，同一事务内从 meta 计数器分配，永不复用。 */
  seq: number;
  projectId: string;
  /** 产生该操作的窗口标识，冲突追溯用。 */
  tabId: string;
  kind: OpKind;
  /** annotation.put/delete 时为完整 Annotation 快照。 */
  payload: unknown;
  /** 写入方基于的 annotation rev；用于并发冲突检测。 */
  baseRev: number | null;
  state: 'pending' | 'applied';
  createdAtUs: Micros;
}

/** 冲突记录：并发修改同一条批注时生成，交由用户处理，不做静默覆盖。 */
export interface Conflict {
  id: string;
  projectId: string;
  annotationId: string;
  /** 当前生效的版本。 */
  local: Annotation;
  /** 被拒绝自动合入的并发版本。 */
  incoming: Annotation;
  incomingOpSeq: number;
  incomingTabId: string;
  createdAtUs: Micros;
  resolved: boolean;
}

export interface PlaybackState {
  projectId: string;
  positionUs: Micros;
  updatedAtUs: Micros;
}

/** 项目级计数器（op seq、annotation id 序号），在 meta store 中持久化。 */
export interface ProjectMeta {
  projectId: string;
  nextOpSeq: number;
  nextAnnotationSeq: number;
}

export interface ProjectSnapshot {
  project: Project;
  annotations: Annotation[];
  conflicts: Conflict[];
  playback: PlaybackState | null;
  lastAppliedSeq: number;
}

export type PersistErrorCode = 'quota-exceeded' | 'media-missing' | 'unknown';

export class PersistError extends Error {
  constructor(
    public readonly code: PersistErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'PersistError';
  }
}

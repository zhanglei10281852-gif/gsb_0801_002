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
  /** 产生当前版本的全局 op 标识（跨机器因果判定用）。 */
  lastOpId?: string;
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
  /** 媒体内容指纹（SHA-256 十六进制）。本地创建的项目可为空，导出时补齐。 */
  mediaSha256?: string;
  /** 项目来源机器（导入的项目记录导出方机器指纹）。 */
  originMachineId?: string;
  /**
   * 脱敏派生包的 id 盐：外部机器分配批注 id 时携带，
   * 保证外部新 id 与内部计数器产生的 id 永不冲突。
   */
  externalSalt?: string;
  /** 该项目由脱敏包派生时，记录来源审批快照（反馈送回时可验证）。 */
  sanitizedFrom?: SanitizedOrigin;
  createdAtUs: Micros;
  updatedAtUs: Micros;
}

/** 脱敏包的来源关系：从哪个审批快照派生、冻结点、快照内容哈希。 */
export interface SanitizedOrigin {
  approvalId: string;
  headSeq: number;
  /** sha256(规范化 JSON(快照批注集合))，用于反馈送回时验证来源。 */
  snapshotHash: string;
}

export type OpKind =
  | 'annotation.put'
  | 'annotation.delete'
  | 'project.update'
  | 'approval.create'
  | 'approval.withdraw';

/**
 * 审批快照：某一时刻批注集合的不可变冻结。
 * 冻结后的修改只能以新的 op 形成新修订；快照内容任何代码路径都不可回写，
 * 撤回也只是追加元数据状态（approval.withdraw op），不改变冻结内容。
 */
export interface Approval {
  /** 稳定标识：apr_<项目内单调序号>_<随机位>，分配后不复用。 */
  id: string;
  projectId: string;
  label: string;
  approver: string;
  note: string;
  createdAtUs: Micros;
  /** 冻结点：纳入快照的最后一条 op。 */
  headSeq: number;
  headOpId: string | null;
  /** 冻结时的批注全集（非删除态），内容不可变。 */
  annotations: Annotation[];
  status: 'active' | 'withdrawn';
  withdrawnAtUs?: Micros;
  withdrawnBy?: string;
}

/**
 * 操作记录（WAL 条目）。每次修改先落一条 pending 的 op，
 * 再在独立事务里应用并标记 applied。重开时重放 pending op，
 * 保证不会出现「半条批注」。
 */
export interface Op {
  /** 项目内单调递增序号，同一事务内从 meta 计数器分配，永不复用。 */
  seq: number;
  /** 全局唯一标识（跨机器去重）：导出/导入时保持不变。 */
  opId?: string;
  projectId: string;
  /** 产生该操作的窗口标识，冲突追溯用。 */
  tabId: string;
  kind: OpKind;
  /** annotation.put/delete 时为完整 Annotation 快照。 */
  payload: unknown;
  /** 写入方基于的 annotation rev；本机并发冲突检测用。 */
  baseRev: number | null;
  /** 写入方基于的版本的 opId；跨机器导入时做因果冲突检测。 */
  baseOpId?: string | null;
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

/** 审阅包导入游标：支持暂停后继续、崩溃恢复与幂等重导。 */
export interface ImportRecord {
  /** = 包校验和（SHA-256），天然幂等键。 */
  packageId: string;
  projectId: string;
  projectName: string;
  originMachineId: string;
  exportedAtUs: Micros;
  totalOps: number;
  /** 下一条待导入 op 在包内数组中的下标。 */
  nextIndex: number;
  /** 本次导入产生的待处理冲突数。 */
  conflicts: number;
  /** 项目是否由本次导入创建（取消时据此整体清理，不留半成品）。 */
  createdProject: boolean;
  status: 'in-progress';
  updatedAtUs: Micros;
}

/** 项目级计数器（op seq、annotation id 序号），在 meta store 中持久化。 */
export interface ProjectMeta {
  projectId: string;
  nextOpSeq: number;
  nextAnnotationSeq: number;
  nextApprovalSeq?: number;
}

export interface ProjectSnapshot {
  project: Project;
  annotations: Annotation[];
  conflicts: Conflict[];
  approvals: Approval[];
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

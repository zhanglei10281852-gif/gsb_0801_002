/**
 * 领域类型定义。
 *
 * 所有可持久化的媒体时间点统一使用「十进制字符串表示的整数微秒」，
 * 避免浮点数误差，并可承载远超 Number.MAX_SAFE_INTEGER 的时长（理论上）。
 */

import type { VectorClock } from "./lib/vclock";

/** 微秒时间点/时长：十进制字符串整数，例如 "123456789" */
export type Microseconds = string;

export type AnnotationStatus = "open" | "in-progress" | "resolved" | "rejected";

export interface Annotation {
  /** 稳定标识，一旦分配不得被另一条记录复用 */
  id: string;
  /** 区间起点（含），微秒 */
  startUs: Microseconds;
  /** 区间终点（含），微秒；必须 >= startUs */
  endUs: Microseconds;
  author: string;
  status: AnnotationStatus;
  tags: string[];
  note: string;
  createdAt: number;
  updatedAt: number;
}

export type MediaKind = "video" | "audio";

export interface ProjectMeta {
  id: string;
  name: string;
  mediaKind: MediaKind;
  mediaName: string;
  /** 媒体总时长（微秒），读取元数据后写入 */
  durationUs: Microseconds | null;
  /** 媒体 Blob 是否已成功持久化；false 表示刷新后会进入媒体失效态 */
  mediaPersisted: boolean;
  /** 最近一次导入或导出的包 ID（谱系链），用于分支共同祖先识别 */
  lastPackageId: string | null;
  /** 当前项目所基于的已批准快照 ID */
  baseSnapshotId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Project {
  meta: ProjectMeta;
  annotations: Annotation[];
  playbackPositionUs: Microseconds;
}

/**
 * 操作事件（事件溯源）。
 * 每一次修改都是一条不可变事件，单条记录原子写入，
 * 从而保证崩溃后不会出现「半条批注」。
 */
export type ProjectEvent =
  | ProjectCreatedEvent
  | AnnotationCreatedEvent
  | AnnotationUpdatedEvent
  | AnnotationDeletedEvent
  | PlaybackMovedEvent
  | ProjectMetaUpdatedEvent
  | ConflictResolvedEvent
  | SnapshotApprovedEvent
  | SnapshotWithdrawnEvent;

interface EventBase {
  /** 事件唯一 ID */
  id: string;
  /** 项目内单调递增序号，由存储适配器在同一事务内分配，保证全局唯一 */
  seq: number;
  /** 产生该事件的窗口实例 ID */
  instanceId: string;
  /** 该实例在产生本事件前已知的最大 seq，用于判定并发 */
  baseSeq: number;
  /** 物理时间戳（毫秒），仅供展示 */
  wallClock: number;
  /**
   * 向量时钟，key 为实例 ID，value 为该实例已产生的事件序号。
   * 用于跨窗口、跨机器（导入审阅包后）的因果判定。
   * 旧数据缺失时由加载层根据 seq/baseSeq 合成。
   */
  vclock?: VectorClock;
}

export interface ProjectCreatedEvent extends EventBase {
  type: "project-created";
  meta: ProjectMeta;
}

export interface AnnotationCreatedEvent extends EventBase {
  type: "annotation-created";
  annotation: Annotation;
}

export interface AnnotationUpdatedEvent extends EventBase {
  type: "annotation-updated";
  annotationId: string;
  /** 仅包含发生变化的字段 */
  changes: Partial<
    Pick<
      Annotation,
      "startUs" | "endUs" | "author" | "status" | "tags" | "note"
    >
  >;
}

export interface AnnotationDeletedEvent extends EventBase {
  type: "annotation-deleted";
  annotationId: string;
}

export interface PlaybackMovedEvent extends EventBase {
  type: "playback-moved";
  positionUs: Microseconds;
}

export interface ProjectMetaUpdatedEvent extends EventBase {
  type: "project-meta-updated";
  changes: Partial<
    Pick<
      ProjectMeta,
      | "name"
      | "durationUs"
      | "mediaPersisted"
      | "lastPackageId"
      | "baseSnapshotId"
    >
  >;
}

export interface ConflictResolvedEvent extends EventBase {
  type: "conflict-resolved";
  /** 被解决的冲突涉及的批注 ID */
  annotationId: string;
  /** 保留的事件 ID */
  keptEventId: string;
  /** 被丢弃的事件 ID 列表 */
  droppedEventIds: string[];
}

/**
 * 审批快照事件：将某个时间点的状态冻结为可追溯快照。
 * 快照内容不可变——后续修改只追加新事件，形成新的修订，绝不回写。
 */
export interface SnapshotApprovedEvent extends EventBase {
  type: "snapshot-approved";
  /** 快照稳定标识 */
  snapshotId: string;
  name: string;
  approver: string;
  note: string;
  /** 快照边界：该事件 ID 所代表的状态尖端（含其所有因果祖先） */
  tipEventId: string;
  approvedAt: number;
}

/** 撤回审批：快照记录本身保留，但标记为已撤回 */
export interface SnapshotWithdrawnEvent extends EventBase {
  type: "snapshot-withdrawn";
  snapshotId: string;
  reason: string;
  withdrawnAt: number;
}

/** 由事件流推导得到的审批快照 */
export interface ApprovalSnapshot {
  snapshotId: string;
  name: string;
  approver: string;
  note: string;
  tipEventId: string;
  approvedAt: number;
  withdrawn: boolean;
  withdrawnReason?: string;
  withdrawnAt?: number;
}

/** 版本比较中单个批注的差异 */
export interface AnnotationDiff {
  annotationId: string;
  kind: "added" | "removed" | "modified";
  /** 修改时的旧值（added 时为 null） */
  before: Annotation | null;
  /** 修改时的新值（removed 时为 null） */
  after: Annotation | null;
  /** 发生变化的字段名 */
  changedFields: string[];
}

export interface VersionDiff {
  fromLabel: string;
  toLabel: string;
  added: Annotation[];
  removed: Annotation[];
  modified: AnnotationDiff[];
  /** 差异覆盖的时间区间（微秒），用于在时间线上高亮 */
  affectedRangeStartUs: Microseconds | null;
  affectedRangeEndUs: Microseconds | null;
}

/** 分支合并分析结果 */
export interface BranchMergeAnalysis {
  /** 共同祖先事件 ID（本地与包都包含的最新事件） */
  commonAncestorEventId: string | null;
  /** 共同祖先对应的已批准快照 ID（若有） */
  commonAncestorSnapshotId: string | null;
  /** 包基于的快照 ID */
  baseSnapshotId: string | null;
  /** 当前项目最新已批准快照 ID */
  currentSnapshotId: string | null;
  /** 是否为基于旧版本的分支（而非快进合并） */
  isBranch: boolean;
  /** 传入分支相对共同祖先新增的批注差异 */
  incomingDiff: VersionDiff | null;
  /** 当前项目相对共同祖先新增的批注差异 */
  localDiff: VersionDiff | null;
}

/** 存储适配器向 UI 暴露的加载结果 */
export interface LoadedProject {
  meta: ProjectMeta;
  events: ProjectEvent[];
  media: Blob | null;
}

/** 应用运行状态，用于驱动各类空态/错误态 UI */
export type AppStatus =
  | "boot"
  | "ready"
  | "processing"
  | "empty"
  | "quota-exceeded"
  | "media-missing"
  | "fatal";

/** 媒体指纹：不包含媒体本体，仅用于导入时校验用户选择的本地文件是否匹配 */
export interface MediaFingerprint {
  algorithm: "sha256";
  /** 十六进制摘要（小写） */
  hash: string;
  /** 媒体字节大小 */
  size: number;
  /** 原始文件名 */
  name: string;
  /** MIME 类型 */
  type: string;
}

/** 审阅包来源信息 */
export interface PackageSource {
  instanceId: string;
  exportedAt: number;
  appVersion: string;
  projectName: string;
}

/** 审阅包清单（不含校验和的部分），即被校验的载荷 */
export interface ReviewPackagePayload {
  format: "media-review-package";
  formatVersion: number;
  /** 包的稳定 ID，用于幂等导入与断点续传 */
  packageId: string;
  /** 本包所基于的上一个包 ID（谱系链首端为 null） */
  parentPackageId: string | null;
  /** 导出时项目所基于的已批准快照 ID（若有） */
  baseSnapshotId: string | null;
  source: PackageSource;
  project: ProjectMeta;
  mediaFingerprint: MediaFingerprint;
  /** 完整操作记录（事件日志），按 seq 升序 */
  events: ProjectEvent[];
}

/** 磁盘上的审阅包文件结构 */
export interface ReviewPackage extends ReviewPackagePayload {
  /** 对 payload 规范化 JSON 的 SHA-256 校验和（小写十六进制） */
  checksum: string;
}

/** 指纹校验结果 */
export type FingerprintMatch =
  | "match"
  | "missing-media"
  | "mismatch"
  | "no-local-media";

/** 导入进度状态 */
export type ImportStatus =
  | "idle"
  | "verifying"
  | "awaiting-media"
  | "importing"
  | "paused"
  | "conflicts"
  | "done"
  | "error";

/** 存储适配器中的导入进度记录，用于断点续传 */
export interface ImportRecord {
  packageId: string;
  projectId: string;
  status: "active" | "paused" | "complete" | "cancelled";
  totalEvents: number;
  appliedEvents: number;
  source: PackageSource;
  projectName: string;
  mediaFingerprint: MediaFingerprint;
  createdAt: number;
  updatedAt: number;
}

/** 单次导入会话的 UI 状态 */
export interface ImportSession {
  status: ImportStatus;
  packageId: string;
  parentPackageId: string | null;
  source: PackageSource | null;
  projectName: string;
  projectId: string | null;
  totalEvents: number;
  appliedEvents: number;
  fingerprint: MediaFingerprint | null;
  fingerprintMatch: FingerprintMatch;
  conflicts: import("./store/conflict").Conflict[];
  error: string | null;
  isNewProject: boolean;
  /** 分支合并分析（旧版本包导入时计算） */
  branchAnalysis: BranchMergeAnalysis | null;
  baseSnapshotId: string | null;
}

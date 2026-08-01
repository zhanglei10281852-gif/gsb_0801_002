/**
 * 领域类型定义。
 *
 * 所有可持久化的媒体时间点统一使用「十进制字符串表示的整数微秒」，
 * 避免浮点数误差，并可承载远超 Number.MAX_SAFE_INTEGER 的时长（理论上）。
 */

/** 微秒时间点/时长：十进制字符串整数，例如 "123456789" */
export type Microseconds = string;

export type AnnotationStatus = 'open' | 'in-progress' | 'resolved' | 'rejected';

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

export type MediaKind = 'video' | 'audio';

export interface ProjectMeta {
  id: string;
  name: string;
  mediaKind: MediaKind;
  mediaName: string;
  /** 媒体总时长（微秒），读取元数据后写入 */
  durationUs: Microseconds | null;
  /** 媒体 Blob 是否已成功持久化；false 表示刷新后会进入媒体失效态 */
  mediaPersisted: boolean;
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
  | ConflictResolvedEvent;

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
}

export interface ProjectCreatedEvent extends EventBase {
  type: 'project-created';
  meta: ProjectMeta;
}

export interface AnnotationCreatedEvent extends EventBase {
  type: 'annotation-created';
  annotation: Annotation;
}

export interface AnnotationUpdatedEvent extends EventBase {
  type: 'annotation-updated';
  annotationId: string;
  /** 仅包含发生变化的字段 */
  changes: Partial<Pick<Annotation, 'startUs' | 'endUs' | 'author' | 'status' | 'tags' | 'note'>>;
}

export interface AnnotationDeletedEvent extends EventBase {
  type: 'annotation-deleted';
  annotationId: string;
}

export interface PlaybackMovedEvent extends EventBase {
  type: 'playback-moved';
  positionUs: Microseconds;
}

export interface ProjectMetaUpdatedEvent extends EventBase {
  type: 'project-meta-updated';
  changes: Partial<Pick<ProjectMeta, 'name' | 'durationUs' | 'mediaPersisted'>>;
}

export interface ConflictResolvedEvent extends EventBase {
  type: 'conflict-resolved';
  /** 被解决的冲突涉及的批注 ID */
  annotationId: string;
  /** 保留的事件 ID */
  keptEventId: string;
  /** 被丢弃的事件 ID 列表 */
  droppedEventIds: string[];
}

/** 存储适配器向 UI 暴露的加载结果 */
export interface LoadedProject {
  meta: ProjectMeta;
  events: ProjectEvent[];
  media: Blob | null;
}

/** 应用运行状态，用于驱动各类空态/错误态 UI */
export type AppStatus =
  | 'boot'
  | 'ready'
  | 'processing'
  | 'empty'
  | 'quota-exceeded'
  | 'media-missing'
  | 'fatal';

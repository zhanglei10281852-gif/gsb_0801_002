/**
 * 统一存储适配器。
 *
 * UI 层只允许依赖本接口，绝不直接触碰 IndexedDB。
 * 替换实现（例如注入故障、换成内存后端用于测试）只需实现同一接口。
 */

import type {
  Annotation,
  Approval,
  Conflict,
  ImportRecord,
  Op,
  OpKind,
  PlaybackState,
  Project,
  ProjectSnapshot,
} from '../lib/types';
import type { ReviewPackage } from '../transfer/package';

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

/** 包谱系分析结果：共同祖先与双方分叉规模。 */
export interface ImportLineage {
  hasProject: boolean;
  /** 双方共同祖先的 opId；完全没有共同历史时为 null。 */
  ancestorOpId: string | null;
  /** 祖先在包内 ops 数组中的下标（-1 表示无共同祖先）。 */
  ancestorIndex: number;
  /** 包带来的、本机没有的新 op 数（分支内容）。 */
  incomingCount: number;
  /** 本机领先的、包里没有的 op 数。 */
  localOnlyCount: number;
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

  // ---------- 审阅包（离线交接） ----------

  /** 本机持久标识（作为包来源展示），首次调用时生成并持久化。 */
  getMachineId(): Promise<string>;

  /** 汇总导出所需的全部持久化数据（先执行崩溃恢复）。媒体缺失时 mediaBlob 为 null。 */
  exportProjectData(projectId: string): Promise<{
    project: Project;
    ops: Op[];
    machineId: string;
    mediaBlob: Blob | null;
  }>;

  /**
   * 导入准备（单事务）：同一 packageId 已存在游标则直接返回（幂等续传）；
   * 项目不存在则以包内固定 id 创建，并写入游标。
   */
  prepareImport(pkg: ReviewPackage): Promise<ImportRecord>;

  /**
   * 应用一包内的一段 op（单事务 = 回滚单元）：按 opId 去重，
   * 因果不匹配生成冲突而非覆盖；随后推进游标。
   */
  applyImportChunk(packageId: string, ops: Op[], nextIndex: number): Promise<Conflict[]>;

  /** 导入完成：清除游标（再次导入同一包将靠 opId 去重而幂等）。 */
  finishImport(packageId: string): Promise<void>;

  getImportRecord(packageId: string): Promise<ImportRecord | null>;
  listActiveImports(): Promise<ImportRecord[]>;

  /** 取消导入：若项目由该导入创建则整体删除，不留半成品。 */
  cancelImport(packageId: string): Promise<void>;

  /** 只读分析包的谱系：共同祖先、包带来的分支规模、本机领先规模。 */
  analyzeImport(pkg: ReviewPackage): Promise<ImportLineage>;

  /** 脱敏派生读取：审批快照 + 冻结点之前的完整 op 历史（不含媒体）。 */
  exportApprovalData(approvalId: string): Promise<{
    project: Project;
    approval: Approval;
    ops: Op[];
  }>;

  // ---------- 审批快照 ----------

  /** 冻结当前批注集合为不可变审批快照（经 op 日志，可导出/同步）。 */
  createApproval(
    projectId: string,
    tabId: string,
    input: { label: string; approver: string; note: string },
  ): Promise<{ op: Op } & ApplyResult>;

  /** 撤回审批：追加状态元数据，冻结内容保持不变，操作可追溯。 */
  withdrawApproval(
    projectId: string,
    tabId: string,
    approvalId: string,
  ): Promise<{ op: Op } & ApplyResult>;
}

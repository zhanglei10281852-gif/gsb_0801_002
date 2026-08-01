import type {
  Annotation,
  AnnotationStatus,
  ApprovalSnapshot,
  FingerprintMatch,
  FullReviewPackagePayload,
  ImportRecord,
  ImportSession,
  LoadedProject,
  Microseconds,
  Project,
  ProjectEvent,
  ProjectMeta,
  RedactedReviewPackagePayload,
  ReviewPackage,
  VersionDiff,
} from "../types";
import { createInstanceId, createStableId } from "../lib/id";
import { compareUs, toUs } from "../lib/time";
import { incrementClock, mergeClocks, type VectorClock } from "../lib/vclock";
import type { StorageAdapter } from "../storage/adapter";
import {
  isQuotaExceeded,
  QuotaExceededStorageError,
  StorageError,
} from "../storage/errors";
import {
  buildPackage,
  buildRedactedPackage,
  computeMediaFingerprint,
  fingerprintMatches,
  parseAndVerifyPackage,
  safePackageFileName,
  safeRedactedPackageFileName,
  downloadJson,
  type PackageSummary,
} from "../transport/package";
import { detectConflicts, type Conflict } from "./conflict";
import { reduceEvents, reduceSnapshotState } from "./reducer";
import {
  analyzeBranchMerge,
  diffAnnotations,
  diffCurrentVsSnapshot,
} from "./version";

const APP_VERSION = "1.0.0";
const IMPORT_BATCH_SIZE = 50;

export type StoreKind = "video" | "audio";

export interface NewProjectInput {
  name: string;
  mediaKind: StoreKind;
  file: File;
}

function fallbackProjectName(file: File): string {
  return file.name.replace(/\.[^.]+$/, "") || "未命名项目";
}

export interface NewAnnotationInput {
  startUs: Microseconds;
  endUs: Microseconds;
  author: string;
  tags: string[];
  note: string;
}

export type StoreErrorKind = "quota" | "not-found" | "fatal";

export interface StoreState {
  loading: boolean;
  processing: boolean;
  projectList: ProjectMeta[];
  currentProjectId: string | null;
  project: Project | null;
  conflicts: Conflict[];
  mediaUrl: string | null;
  mediaMissing: boolean;
  /** 非致命告警，例如媒体未能持久化（刷新后会失效） */
  warning: string | null;
  error: { kind: StoreErrorKind; message: string } | null;
  /** 当前导入会话 */
  importSession: ImportSession | null;
  /** 当前项目的审批快照 */
  snapshots: ApprovalSnapshot[];
  /** 当前项目最新未撤回的审批快照 */
  currentSnapshot: ApprovalSnapshot | null;
  /** 当前选择用于比较的快照 ID */
  comparisonSnapshotId: string | null;
  /** 比较结果 */
  versionDiff: VersionDiff | null;
}

const BROADCAST_CHANNEL = "media-review-desk-sync";

type BroadcastMessage =
  | { type: "project-changed"; projectId: string; fromInstance: string }
  | { type: "project-created"; fromInstance: string }
  | { type: "project-deleted"; projectId: string; fromInstance: string };

type Listener = () => void;

/**
 * 项目存储门面（framework-agnostic）。
 *
 * 所有持久化都通过 StorageAdapter 完成；本类负责：
 *  - 事件溯源（重放事件得到当前状态）；
 *  - 追加事件并分配 baseSeq；
 *  - 通过 BroadcastChannel 在多窗口间同步；
 *  - 检测并暴露并发冲突；
 *  - 管理媒体 ObjectURL。
 *
 * React 通过 useSyncExternalStore 订阅。
 */
export class ProjectStore {
  private state: StoreState = {
    loading: true,
    processing: false,
    projectList: [],
    currentProjectId: null,
    project: null,
    conflicts: [],
    mediaUrl: null,
    mediaMissing: false,
    warning: null,
    error: null,
    importSession: null,
    snapshots: [],
    currentSnapshot: null,
    comparisonSnapshotId: null,
    versionDiff: null,
  };

  private listeners = new Set<Listener>();
  private readonly instanceId = createInstanceId();
  private knownSeq = 0;
  private currentClock: VectorClock = {};
  private channel: BroadcastChannel | null = null;
  private suppressBroadcast = false;
  private importPkg: ReviewPackage | null = null;
  private importAbort = false;
  /** 外部反馈导入时需要跳过的基线事件 ID（脱敏包合成的 project-created/annotation-created） */
  private feedbackBaselineEventIds: Set<string> | null = null;
  /** 外部反馈所基于的快照尖端向量时钟，用于将反馈事件因果接续到快照之后 */
  private feedbackTipVclock: VectorClock | null = null;
  /** 本次导入实际要写入的事件列表（脱敏包为合成事件，反馈包为过滤后事件） */
  private importEvents: ProjectEvent[] | null = null;

  constructor(private readonly adapter: StorageAdapter) {
    if (typeof BroadcastChannel !== "undefined") {
      this.channel = new BroadcastChannel(BROADCAST_CHANNEL);
      this.channel.onmessage = (ev: MessageEvent<BroadcastMessage>) =>
        this.onBroadcast(ev.data);
    }
  }

  getSnapshot = (): StoreState => this.state;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getInstanceId(): string {
    return this.instanceId;
  }

  /** 构造新事件的公共字段，并把本实例的向量时钟分量 +1 */
  private nextEventBase(
    wallClock: number,
  ): Pick<
    ProjectEvent,
    "id" | "seq" | "instanceId" | "baseSeq" | "wallClock" | "vclock"
  > {
    return {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock,
      vclock: incrementClock(this.currentClock, this.instanceId),
    };
  }

  private setState(patch: Partial<StoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l();
  }

  private broadcast(msg: BroadcastMessage): void {
    if (this.suppressBroadcast) return;
    try {
      this.channel?.postMessage(msg);
    } catch {
      /* 广播失败不影响本地写入 */
    }
  }

  private onBroadcast(msg: BroadcastMessage): void {
    if (msg.fromInstance === this.instanceId) return;
    if (msg.type === "project-created") {
      void this.refreshProjectList();
    } else if (msg.type === "project-deleted") {
      void this.refreshProjectList();
      if (this.state.currentProjectId === msg.projectId) {
        this.closeProject();
      }
    } else if (msg.type === "project-changed") {
      void this.refreshProjectList();
      if (this.state.currentProjectId === msg.projectId) {
        void this.reloadCurrentProject();
      }
    }
  }

  async init(): Promise<void> {
    try {
      await this.adapter.init();
      await this.refreshProjectList();
      this.setState({ loading: false });
    } catch (err) {
      this.setState({
        loading: false,
        error: { kind: "fatal", message: describeError(err) },
      });
    }
  }

  async refreshProjectList(): Promise<void> {
    const list = await this.adapter.listProjects();
    this.setState({ projectList: list });
  }

  async createProject(input: NewProjectInput): Promise<string> {
    this.setState({ processing: true, error: null, warning: null });
    const now = Date.now();
    const id = createStableId();
    const meta: ProjectMeta = {
      id,
      name: input.name.trim() || fallbackProjectName(input.file),
      mediaKind: input.mediaKind,
      mediaName: input.file.name,
      durationUs: null,
      mediaPersisted: true,
      lastPackageId: null,
      baseSnapshotId: null,
      derivedFromRedactedPackageId: null,
      createdAt: now,
      updatedAt: now,
    };
    const event: ProjectEvent = {
      ...this.nextEventBase(now),
      baseSeq: 0,
      vclock: incrementClock({}, this.instanceId),
      type: "project-created",
      meta: { ...meta },
    };

    let media: Blob | null = input.file;
    try {
      await this.adapter.createProject(meta, event, media);
    } catch (err) {
      if (isQuotaExceeded(err)) {
        // 存储不足：尝试不带媒体 Blob 创建项目，媒体刷新后会失效
        media = null;
        const metaLite: ProjectMeta = { ...meta, mediaPersisted: false };
        const eventLite: ProjectEvent = {
          ...event,
          meta: { ...metaLite },
        };
        await this.adapter.createProject(metaLite, eventLite, null);
        await this.refreshProjectList();
        this.setState({
          processing: false,
          warning:
            "本地存储空间不足，媒体文件未持久化。当前可继续审阅，但关闭页面后需要重新选择媒体文件。",
        });
        this.broadcast({
          type: "project-created",
          fromInstance: this.instanceId,
        });
        await this.openProject(id);
        return id;
      }
      throw err;
    }

    await this.refreshProjectList();
    this.setState({ processing: false });
    this.broadcast({ type: "project-created", fromInstance: this.instanceId });
    await this.openProject(id);
    return id;
  }

  async openProject(projectId: string): Promise<void> {
    this.releaseMediaUrl();
    this.setState({
      loading: true,
      currentProjectId: projectId,
      project: null,
      conflicts: [],
      mediaUrl: null,
      mediaMissing: false,
      error: null,
      warning: null,
    });

    try {
      const loaded = await this.adapter.loadProject(projectId);
      this.applyLoadedProject(loaded);
      this.setState({ loading: false });
    } catch (err) {
      this.setState({
        loading: false,
        error: {
          kind:
            err instanceof StorageError && err.name === "NotFoundStorageError"
              ? "not-found"
              : "fatal",
          message: describeError(err),
        },
      });
    }
  }

  private applyLoadedProject(loaded: LoadedProject): void {
    this.knownSeq = loaded.events.reduce((m, e) => Math.max(m, e.seq), 0);
    const reduced = reduceEvents(loaded.events);
    const conflicts = detectConflicts(loaded.events);
    this.currentClock = reduced.clock;
    this.rawEventsForCurrent = loaded.events;

    const meta = reduced.meta ?? loaded.meta;
    // 兼容旧数据：补齐新增的谱系字段
    if (meta.derivedFromRedactedPackageId === undefined) {
      meta.derivedFromRedactedPackageId = null;
    }
    if (meta.lastPackageId === undefined) meta.lastPackageId = null;
    if (meta.baseSnapshotId === undefined) meta.baseSnapshotId = null;

    const project: Project = {
      meta,
      annotations: Array.from(reduced.annotations.values()).sort((a, b) =>
        compareUs(a.startUs, b.startUs),
      ),
      playbackPositionUs: reduced.playbackPositionUs,
    };

    let mediaUrl: string | null = null;
    let mediaMissing = false;
    if (loaded.media) {
      mediaUrl = URL.createObjectURL(loaded.media);
    } else {
      mediaMissing = true;
    }

    const snapshots = reduced.snapshots;
    const currentSnapshot =
      [...snapshots].reverse().find((s) => !s.withdrawn) ?? null;

    this.setState({
      project,
      conflicts,
      mediaUrl,
      mediaMissing,
      currentProjectId: meta.id,
      snapshots,
      currentSnapshot,
      comparisonSnapshotId: null,
      versionDiff: null,
    });
  }

  private releaseMediaUrl(): void {
    if (this.state.mediaUrl) {
      URL.revokeObjectURL(this.state.mediaUrl);
    }
  }

  closeProject(): void {
    this.releaseMediaUrl();
    this.knownSeq = 0;
    this.rawEventsForCurrent = null;
    this.setState({
      currentProjectId: null,
      project: null,
      conflicts: [],
      mediaUrl: null,
      mediaMissing: false,
      error: null,
      warning: null,
      snapshots: [],
      currentSnapshot: null,
      comparisonSnapshotId: null,
      versionDiff: null,
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.adapter.deleteProject(projectId);
    if (this.state.currentProjectId === projectId) {
      this.closeProject();
    }
    await this.refreshProjectList();
    this.broadcast({
      type: "project-deleted",
      projectId,
      fromInstance: this.instanceId,
    });
  }

  /** 媒体失效后重新链接本地文件 */
  async relinkMedia(file: File): Promise<void> {
    if (!this.state.currentProjectId) throw new Error("没有打开的项目");
    this.setState({ processing: true, warning: null });
    try {
      await this.adapter.putMedia(this.state.currentProjectId, file);
      const mediaUrl = URL.createObjectURL(file);
      this.setState({
        processing: false,
        mediaUrl,
        mediaMissing: false,
        warning: null,
      });
      if (this.state.project) {
        const updatedMeta: ProjectMeta = {
          ...this.state.project.meta,
          mediaPersisted: true,
          mediaName: file.name,
        };
        this.setState({
          project: { ...this.state.project, meta: updatedMeta },
        });
      }
      this.broadcast({
        type: "project-changed",
        projectId: this.state.currentProjectId,
        fromInstance: this.instanceId,
      });
    } catch (err) {
      this.setState({
        processing: false,
        error: {
          kind: isQuotaExceeded(err) ? "quota" : "fatal",
          message: describeError(err),
        },
      });
    }
  }

  async setDuration(durationUs: Microseconds): Promise<void> {
    if (!this.state.currentProjectId || !this.state.project) return;
    if (this.state.project.meta.durationUs === durationUs) return;
    const event: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "project-meta-updated",
      changes: { durationUs: toUs(durationUs) },
    };
    await this.appendAndApply(event);
  }

  async setPlaybackPosition(positionUs: Microseconds): Promise<void> {
    if (!this.state.currentProjectId || !this.state.project) return;
    const project = this.state.project;
    this.setState({
      project: { ...project, playbackPositionUs: positionUs },
    });
    await this.schedulePlaybackPersist(positionUs);
  }

  private playbackTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPlaybackUs: Microseconds | null = null;
  private playbackFlush: {
    promise: Promise<void>;
    resolve: () => void;
  } | null = null;

  private schedulePlaybackPersist(positionUs: Microseconds): Promise<void> {
    this.pendingPlaybackUs = positionUs;
    if (!this.playbackFlush) {
      this.playbackFlush = createDeferred();
    }
    if (!this.playbackTimer) {
      this.playbackTimer = setTimeout(() => {
        this.playbackTimer = null;
        void this.flushPlayback();
      }, 800);
    }
    return this.playbackFlush.promise;
  }

  private async flushPlayback(): Promise<void> {
    if (this.playbackTimer) {
      clearTimeout(this.playbackTimer);
      this.playbackTimer = null;
    }
    const pos = this.pendingPlaybackUs;
    this.pendingPlaybackUs = null;
    const flush = this.playbackFlush;
    this.playbackFlush = null;
    if (!pos || !this.state.currentProjectId) {
      flush?.resolve();
      return;
    }
    const event: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "playback-moved",
      positionUs: pos,
    };
    try {
      await this.appendAndApply(event, { skipBroadcast: true });
    } catch {
      /* 播放位置持久化失败不阻断使用 */
    } finally {
      flush?.resolve();
    }
  }

  /** 立即将待持久化的播放位置落盘（用于关闭页面前） */
  async flush(): Promise<void> {
    if (this.playbackTimer || this.pendingPlaybackUs !== null) {
      await this.flushPlayback();
    }
    if (this.playbackFlush) await this.playbackFlush.promise;
  }

  async addAnnotation(input: NewAnnotationInput): Promise<string> {
    if (!this.state.currentProjectId || !this.state.project) {
      throw new Error("没有打开的项目");
    }
    validateRange(input.startUs, input.endUs);
    const now = Date.now();
    const annotation: Annotation = {
      id: createStableId(),
      startUs: toUs(input.startUs),
      endUs: toUs(input.endUs),
      author: input.author.trim() || "匿名",
      status: "open",
      tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
      note: input.note,
      createdAt: now,
      updatedAt: now,
    };
    const event: ProjectEvent = {
      ...this.nextEventBase(now),
      type: "annotation-created",
      annotation,
    };
    await this.appendAndApply(event);
    return annotation.id;
  }

  async updateAnnotation(
    id: string,
    changes: Partial<
      Pick<
        Annotation,
        "startUs" | "endUs" | "author" | "status" | "tags" | "note"
      >
    >,
  ): Promise<void> {
    if (!this.state.project) return;
    const current = this.state.project.annotations.find((a) => a.id === id);
    if (!current) throw new Error(`批注不存在: ${id}`);

    const normalized: typeof changes = { ...changes };
    if (changes.startUs) normalized.startUs = toUs(changes.startUs);
    if (changes.endUs) normalized.endUs = toUs(changes.endUs);

    const newStart = normalized.startUs ?? current.startUs;
    const newEnd = normalized.endUs ?? current.endUs;
    validateRange(newStart, newEnd);

    if (normalized.tags) {
      normalized.tags = [
        ...new Set(normalized.tags.map((t) => t.trim()).filter(Boolean)),
      ];
    }

    const event: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "annotation-updated",
      annotationId: id,
      changes: normalized,
    };
    await this.appendAndApply(event);
  }

  async setAnnotationStatus(
    id: string,
    status: AnnotationStatus,
  ): Promise<void> {
    await this.updateAnnotation(id, { status });
  }

  async deleteAnnotation(id: string): Promise<void> {
    const event: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "annotation-deleted",
      annotationId: id,
    };
    await this.appendAndApply(event);
  }

  /**
   * 解决冲突：保留 keptEventId 对应的版本，丢弃其余并发事件。
   */
  async resolveConflict(
    annotationId: string,
    keptEventId: string,
  ): Promise<void> {
    const conflict = this.state.conflicts.find(
      (c) => c.annotationId === annotationId,
    );
    if (!conflict) return;
    const droppedEventIds = conflict.events
      .filter((e) => e.id !== keptEventId)
      .map((e) => e.id);

    const event: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "conflict-resolved",
      annotationId,
      keptEventId,
      droppedEventIds,
    };
    await this.appendAndApply(event);
  }

  private async appendAndApply(
    event: ProjectEvent,
    options: { skipBroadcast?: boolean } = {},
  ): Promise<void> {
    if (!this.state.currentProjectId) throw new Error("没有打开的项目");
    const projectId = this.state.currentProjectId;
    try {
      const assignedSeq = await this.adapter.appendEvent(projectId, event);
      this.knownSeq = assignedSeq;
      if (event.vclock) {
        this.currentClock = mergeClocks(this.currentClock, event.vclock);
      }
      await this.reloadCurrentProject();
      await this.refreshProjectList();
      if (!options.skipBroadcast) {
        this.broadcast({
          type: "project-changed",
          projectId,
          fromInstance: this.instanceId,
        });
      }
    } catch (err) {
      if (isQuotaExceeded(err)) {
        this.setState({
          error: { kind: "quota", message: describeError(err) },
        });
      } else {
        this.setState({
          error: { kind: "fatal", message: describeError(err) },
        });
      }
      throw err;
    }
  }

  private async reloadCurrentProject(): Promise<void> {
    if (!this.state.currentProjectId) return;
    const loaded = await this.adapter.loadProject(this.state.currentProjectId);
    this.applyLoadedProject(loaded);
  }

  // ===================== 审批快照与版本比较 =====================

  /**
   * 将当前状态冻结为审批快照。快照内容不可变：后续修改只追加新事件，
   * 形成新的修订，绝不回写已批准内容。
   */
  async approveSnapshot(input: {
    name: string;
    approver: string;
    note?: string;
  }): Promise<string> {
    if (!this.state.currentProjectId || !this.state.project) {
      throw new Error("没有打开的项目");
    }
    const snapshotId = createStableId();
    // tipEventId 使用最后一条已落盘事件的 ID；快照状态 = 该事件的因果祖先
    const loaded = await this.adapter.loadProject(this.state.currentProjectId);
    const tipEvent = [...loaded.events].sort((a, b) => b.seq - a.seq)[0];
    if (!tipEvent) throw new Error("项目尚无事件，无法创建快照");

    const now = Date.now();
    const event: ProjectEvent = {
      ...this.nextEventBase(now),
      type: "snapshot-approved",
      snapshotId,
      name: input.name.trim() || `审批 ${new Date(now).toLocaleString()}`,
      approver: input.approver.trim() || "复核负责人",
      note: input.note?.trim() ?? "",
      tipEventId: tipEvent.id,
      approvedAt: now,
    };
    await this.appendAndApply(event);

    // 更新项目的 baseSnapshotId
    const metaEvent: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "project-meta-updated",
      changes: { baseSnapshotId: snapshotId },
    };
    await this.appendAndApply(metaEvent);
    return snapshotId;
  }

  /** 撤回审批：快照记录保留，但标记为已撤回 */
  async withdrawSnapshot(snapshotId: string, reason: string): Promise<void> {
    const event: ProjectEvent = {
      ...this.nextEventBase(Date.now()),
      type: "snapshot-withdrawn",
      snapshotId,
      reason: reason.trim() || "撤回审批",
      withdrawnAt: Date.now(),
    };
    await this.appendAndApply(event);
  }

  /** 比较当前修订与指定快照，返回差异（微秒定位） */
  compareWithSnapshot(snapshotId: string): VersionDiff | null {
    if (!this.state.currentProjectId || !this.state.project) return null;
    const snap = this.state.snapshots.find((s) => s.snapshotId === snapshotId);
    if (!snap) return null;
    const diff = diffCurrentVsSnapshot(
      this.rawEventsForCurrent ?? [],
      snap.tipEventId,
      snap.name,
    );
    this.setState({
      comparisonSnapshotId: snapshotId,
      versionDiff: diff,
    });
    return diff;
  }

  clearComparison(): void {
    this.setState({ comparisonSnapshotId: null, versionDiff: null });
  }

  /** 仅供内部：缓存当前项目的原始事件，供版本比较使用 */
  private rawEventsForCurrent: ProjectEvent[] | null = null;

  /** 仅供测试：关闭广播通道 */
  _shutdownChannel(): void {
    this.channel?.close();
    this.channel = null;
  }

  // ===================== 导出审阅包 =====================

  /**
   * 导出当前项目为审阅包（不含媒体本体）。
   * @param onProgress 计算媒体指纹的进度回调（0..1，受限于 arrayBuffer 读取，可能直接跳到 1）
   */
  async exportCurrentPackage(
    onProgress?: (ratio: number) => void,
  ): Promise<import("../types").FullReviewPackage> {
    if (!this.state.currentProjectId || !this.state.project) {
      throw new Error("没有打开的项目，无法导出");
    }
    const projectId = this.state.currentProjectId;
    const loaded = await this.adapter.loadProject(projectId);
    if (!loaded.media) {
      throw new Error(
        "媒体文件未持久化，无法计算指纹；请先重新链接媒体文件后再导出。",
      );
    }
    onProgress?.(0.2);
    const mediaFingerprint = await computeMediaFingerprint(loaded.media, {
      name: this.state.project.meta.mediaName,
      type: loaded.media.type,
    });
    onProgress?.(0.9);
    const pkg = await buildPackage({
      packageId: createStableId(),
      parentPackageId: this.state.project.meta.lastPackageId,
      baseSnapshotId:
        this.state.currentSnapshot?.snapshotId ??
        this.state.project.meta.baseSnapshotId,
      derivedFromRedactedPackageId:
        this.state.project.meta.derivedFromRedactedPackageId,
      source: {
        instanceId: this.instanceId,
        appVersion: APP_VERSION,
        projectName: this.state.project.meta.name,
      },
      project: this.state.project.meta,
      mediaFingerprint,
      events: loaded.events,
    });
    onProgress?.(1);

    // 记录谱系：本次导出成为本项目的最新包
    await this.adapter.updateMeta(projectId, { lastPackageId: pkg.packageId });
    await this.refreshProjectList();
    if (this.state.project) {
      this.setState({
        project: {
          ...this.state.project,
          meta: { ...this.state.project.meta, lastPackageId: pkg.packageId },
        },
      });
    }
    return pkg;
  }

  /** 导出并触发浏览器下载 */
  async downloadCurrentPackage(
    onProgress?: (ratio: number) => void,
  ): Promise<void> {
    const pkg = await this.exportCurrentPackage(onProgress);
    const fileName = safePackageFileName(pkg.project.name);
    downloadJson(pkg, fileName);
  }

  // ===================== 脱敏审阅包（对外协作） =====================

  /**
   * 从指定审批快照派生脱敏审阅包。
   *
   * - 不含媒体本体，仅保留媒体指纹（文件名替换为通用名）；
   * - 内部作者真实姓名替换为不可逆别名（审阅人 A/B/C…）；
   * - 保留原始批注 ID、微秒定位、tags、status、note，使外部审阅人能围绕同一时间线给意见；
   * - 保留 baseSnapshotId/derivedFromSnapshotId 以建立可验证的来源关系；
   * - 已批准快照不可变：本操作只读取快照状态，不修改任何历史事件。
   */
  async exportRedactedPackage(
    snapshotId: string,
    onProgress?: (ratio: number) => void,
  ): Promise<ReviewPackage> {
    if (!this.state.currentProjectId || !this.state.project) {
      throw new Error("没有打开的项目，无法导出脱敏包");
    }
    const snap = this.state.snapshots.find((s) => s.snapshotId === snapshotId);
    if (!snap) {
      throw new Error(`审批快照不存在: ${snapshotId}`);
    }
    if (snap.withdrawn) {
      throw new Error("不能从已撤回的快照派生脱敏包");
    }

    const projectId = this.state.currentProjectId;
    const loaded = await this.adapter.loadProject(projectId);
    if (!loaded.media) {
      throw new Error(
        "媒体文件未持久化，无法计算指纹；请先重新链接媒体文件后再导出。",
      );
    }

    onProgress?.(0.2);
    const mediaFingerprint = await computeMediaFingerprint(loaded.media, {
      name: this.state.project.meta.mediaName,
      type: loaded.media.type,
    });
    onProgress?.(0.6);

    // 还原快照时刻的批注状态（不可变历史）
    const snapState = reduceSnapshotState(loaded.events, snap.tipEventId);
    if (!snapState.meta) {
      throw new Error("无法还原快照状态，快照边界事件可能已损坏");
    }

    const pkg = await buildRedactedPackage({
      packageId: createStableId(),
      parentPackageId: this.state.project.meta.lastPackageId,
      baseSnapshotId: snapshotId,
      source: {
        instanceId: this.instanceId,
        appVersion: APP_VERSION,
        projectName: this.state.project.meta.name,
      },
      project: this.state.project.meta,
      mediaFingerprint,
      annotations: snapState.annotations.map((a) => ({
        id: a.id,
        startUs: a.startUs,
        endUs: a.endUs,
        author: a.author,
        status: a.status,
        tags: a.tags,
        note: a.note,
      })),
    });
    onProgress?.(1);

    // 记录谱系：本次脱敏导出成为本项目已知最新包，便于反馈导回时识别
    await this.adapter.updateMeta(projectId, { lastPackageId: pkg.packageId });
    await this.refreshProjectList();
    if (this.state.project) {
      this.setState({
        project: {
          ...this.state.project,
          meta: { ...this.state.project.meta, lastPackageId: pkg.packageId },
        },
      });
    }
    return pkg;
  }

  /** 导出脱敏包并触发浏览器下载 */
  async downloadRedactedPackage(
    snapshotId: string,
    onProgress?: (ratio: number) => void,
  ): Promise<void> {
    const pkg = await this.exportRedactedPackage(snapshotId, onProgress);
    if (pkg.packageKind !== "redacted") return;
    const fileName = safeRedactedPackageFileName(pkg.project.name);
    downloadJson(pkg, fileName);
  }

  /** 将脱敏批注合成外部审阅项目的初始事件（项目创建 + 快照批注创建） */
  private synthesizeRedactedProjectEvents(
    payload: RedactedReviewPackagePayload,
  ): ProjectEvent[] {
    const now = Date.now();
    const baseClock = incrementClock({}, this.instanceId);
    const meta: ProjectMeta = {
      ...payload.project,
      mediaPersisted: false,
      lastPackageId: payload.packageId,
      baseSnapshotId: payload.baseSnapshotId,
      derivedFromRedactedPackageId: payload.packageId,
      updatedAt: now,
    };

    const events: ProjectEvent[] = [];
    let clock = baseClock;
    const createEvent: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: 0,
      wallClock: now,
      vclock: clock,
      type: "project-created",
      meta,
    };
    events.push(createEvent);

    for (const ra of payload.annotations) {
      clock = incrementClock(clock, this.instanceId);
      const annotation: Annotation = {
        id: ra.id,
        startUs: ra.startUs,
        endUs: ra.endUs,
        author: ra.authorAlias,
        status: ra.status,
        tags: [...ra.tags],
        note: ra.note,
        createdAt: now,
        updatedAt: now,
      };
      events.push({
        id: createStableId(),
        seq: 0,
        instanceId: this.instanceId,
        baseSeq: events.length,
        wallClock: now,
        vclock: clock,
        type: "annotation-created",
        annotation,
      });
    }
    return events;
  }

  /**
   * 判定一个完整包是否为针对本项目的外部反馈：
   * 其 baseSnapshotId 命中本项目一个已批准快照，且包内含有「事件 ID 不在本地」
   * 但创建了该快照已有批注的合成事件（脱敏包导入时合成的 annotation-created）。
   * 常规分支合并中共享历史事件的 ID 在本地已存在，不会被误判为反馈基线。
   * 返回需要过滤掉的基线事件 ID 集合，以及快照尖端的向量时钟（用于重写反馈事件的因果关系）。
   */
  private detectExternalFeedback(
    pkg: FullReviewPackagePayload,
    localEvents: ProjectEvent[],
  ): {
    isFeedback: boolean;
    baselineEventIds: Set<string>;
    snapshotId: string | null;
    tipVclock: VectorClock | null;
  } {
    if (!pkg.baseSnapshotId) {
      return {
        isFeedback: false,
        baselineEventIds: new Set(),
        snapshotId: null,
        tipVclock: null,
      };
    }
    const reduced = reduceEvents(localEvents);
    const snap = reduced.snapshots.find(
      (s) => s.snapshotId === pkg.baseSnapshotId && !s.withdrawn,
    );
    if (!snap) {
      return {
        isFeedback: false,
        baselineEventIds: new Set(),
        snapshotId: null,
        tipVclock: null,
      };
    }
    const snapState = reduceSnapshotState(localEvents, snap.tipEventId);
    const snapAnnotationIds = new Set(snapState.annotations.map((a) => a.id));
    const localEventIds = new Set(localEvents.map((e) => e.id));
    const tipEvent = localEvents.find((e) => e.id === snap.tipEventId);
    const tipVclock = tipEvent?.vclock ?? null;

    // 找包内「合成的」基线事件：事件 ID 不在本地，但创建的批注 ID 属于快照
    const baselineEventIds = new Set<string>();
    let foundBaseline = false;
    for (const e of pkg.events) {
      if (localEventIds.has(e.id)) continue; // 共享历史事件，不是合成基线
      if (e.type === "project-created") {
        baselineEventIds.add(e.id);
      } else if (
        e.type === "annotation-created" &&
        snapAnnotationIds.has(e.annotation.id)
      ) {
        baselineEventIds.add(e.id);
        foundBaseline = true;
      }
    }

    return {
      isFeedback: foundBaseline,
      baselineEventIds,
      snapshotId: snap.snapshotId,
      tipVclock,
    };
  }

  // ===================== 导入审阅包 =====================

  /**
   * 解析并校验审阅包文件，返回摘要但不写入任何数据。
   * 校验失败会抛出 PackageValidationError。
   */
  async inspectPackageFile(
    file: File,
  ): Promise<{ summary: PackageSummary; pkg: ReviewPackage }> {
    const text = await file.text();
    return parseAndVerifyPackage(text);
  }

  private emptyImportSession(
    pkg: ReviewPackage,
    summary: PackageSummary,
    isNewProject: boolean,
    fingerprintMatch: FingerprintMatch,
  ): ImportSession {
    const isRedacted = pkg.packageKind === "redacted";
    const totalEvents = isRedacted
      ? summary.annotationCount + 1
      : summary.eventCount;
    return {
      status: "verifying",
      packageId: pkg.packageId,
      packageKind: pkg.packageKind,
      parentPackageId: pkg.parentPackageId,
      baseSnapshotId: pkg.baseSnapshotId,
      source: summary.source,
      projectName: summary.project.name,
      projectId: summary.project.id,
      totalEvents,
      appliedEvents: 0,
      fingerprint: summary.mediaFingerprint,
      fingerprintMatch,
      conflicts: [],
      error: null,
      isNewProject,
      branchAnalysis: null,
      redactedAnnotations: isRedacted
        ? (pkg as RedactedReviewPackagePayload).annotations
        : null,
      isExternalFeedback: false,
      feedbackBaseSnapshotId: null,
    };
  }

  /**
   * 开始导入审阅包。
   * 流程：校验 -> 幂等检查 -> 确定目标项目 -> 指纹匹配 -> 批量写入 -> 冲突检测。
   * 包损坏时在写入前抛出，不留下任何数据。
   */
  async startImport(
    pkg: ReviewPackage,
    summary: PackageSummary,
  ): Promise<void> {
    this.importAbort = false;
    this.importPkg = pkg;
    this.feedbackBaselineEventIds = null;
    this.feedbackTipVclock = null;
    this.importEvents = null;

    // 幂等：该包已完整导入过
    const existing = await this.adapter.getImport(pkg.packageId);
    if (existing?.status === "complete") {
      const session: ImportSession = {
        status: "done",
        packageId: pkg.packageId,
        packageKind: pkg.packageKind,
        parentPackageId: pkg.parentPackageId,
        baseSnapshotId: pkg.baseSnapshotId,
        source: summary.source,
        projectName: summary.project.name,
        projectId: existing.projectId,
        totalEvents:
          pkg.packageKind === "redacted"
            ? summary.annotationCount + 1
            : summary.eventCount,
        appliedEvents: existing.totalEvents,
        fingerprint: summary.mediaFingerprint,
        fingerprintMatch: "match",
        conflicts: [],
        error: null,
        isNewProject: false,
        branchAnalysis: null,
        redactedAnnotations:
          pkg.packageKind === "redacted"
            ? (pkg as RedactedReviewPackagePayload).annotations
            : null,
        isExternalFeedback: false,
        feedbackBaseSnapshotId: null,
      };
      this.setState({ importSession: session });
      await this.refreshProjectList();
      return;
    }

    const isRedacted = pkg.packageKind === "redacted";

    // 脱敏包总是派生为一个新的外部审阅项目；若同 ID 项目已存在则拒绝，避免污染原项目
    let projectExists = this.state.projectList.some(
      (p) => p.id === pkg.project.id,
    );
    if (isRedacted && projectExists) {
      throw new Error(
        "已存在同 ID 的项目。脱敏审阅包应在外部机器上导入为独立的审阅项目，不能导入回原项目。",
      );
    }

    const session = this.emptyImportSession(
      pkg,
      summary,
      !projectExists,
      "no-local-media",
    );
    this.setState({ importSession: session });

    // 指纹匹配：若目标项目已有媒体则比对
    let fingerprintMatch: FingerprintMatch = "no-local-media";
    if (projectExists) {
      try {
        const loaded = await this.adapter.loadProject(pkg.project.id);
        if (loaded.media) {
          const localFp = await computeMediaFingerprint(loaded.media, {
            name: pkg.project.mediaName,
            type: loaded.media.type,
          });
          fingerprintMatch = fingerprintMatches(localFp, pkg.mediaFingerprint)
            ? "match"
            : "mismatch";
        } else {
          fingerprintMatch = "missing-media";
        }
      } catch {
        fingerprintMatch = "missing-media";
      }
    }
    session.fingerprintMatch = fingerprintMatch;

    // 完整包：分支分析 + 外部反馈识别
    if (!isRedacted && projectExists) {
      try {
        const loaded = await this.adapter.loadProject(pkg.project.id);
        const fullPkg = pkg as FullReviewPackagePayload;

        // 检测是否为基于脱敏包的外部反馈
        const feedback = this.detectExternalFeedback(fullPkg, loaded.events);
        if (feedback.isFeedback) {
          session.isExternalFeedback = true;
          session.feedbackBaseSnapshotId = feedback.snapshotId;
          this.feedbackBaselineEventIds = feedback.baselineEventIds;
          this.feedbackTipVclock = feedback.tipVclock;

          // 计算外部反馈相对快照的差异预览（只看非基线事件涉及的批注）
          const snap = reduceEvents(loaded.events).snapshots.find(
            (s) => s.snapshotId === feedback.snapshotId,
          );
          if (snap) {
            const snapState = reduceSnapshotState(
              loaded.events,
              snap.tipEventId,
            );
            const feedbackEvents = fullPkg.events.filter(
              (e) => !feedback.baselineEventIds.has(e.id),
            );
            const combined = [...loaded.events, ...feedbackEvents];
            const feedbackReduced = reduceEvents(combined);
            const touchedIds = new Set<string>();
            for (const e of feedbackEvents) {
              if (e.type === "annotation-created")
                touchedIds.add(e.annotation.id);
              if (e.type === "annotation-updated")
                touchedIds.add(e.annotationId);
              if (e.type === "annotation-deleted")
                touchedIds.add(e.annotationId);
            }
            const feedbackAnnotations = Array.from(
              feedbackReduced.annotations.values(),
            ).filter((a) => touchedIds.has(a.id));
            session.branchAnalysis = {
              commonAncestorEventId: snap.tipEventId,
              commonAncestorSnapshotId: snap.snapshotId,
              baseSnapshotId: fullPkg.baseSnapshotId,
              currentSnapshotId: snap.snapshotId,
              isBranch: false,
              incomingDiff: diffAnnotations(
                snapState.annotations,
                feedbackAnnotations,
                snap.name,
                "外部反馈",
              ),
              localDiff: null,
            };
          }
        } else {
          // 常规分支合并分析
          const reduced = reduceEvents(loaded.events);
          const snapshotTipMap = new Map<string, string>();
          for (const s of reduced.snapshots) {
            snapshotTipMap.set(s.snapshotId, s.tipEventId);
          }
          const currentSnapshot =
            [...reduced.snapshots].reverse().find((s) => !s.withdrawn) ?? null;
          session.branchAnalysis = analyzeBranchMerge(
            loaded.events,
            fullPkg.events,
            {
              baseSnapshotId: fullPkg.baseSnapshotId,
              currentSnapshotId: currentSnapshot?.snapshotId ?? null,
              snapshotTipBySnapshotId: snapshotTipMap,
            },
          );
        }
      } catch {
        // 分析失败不阻断导入
      }
    }

    session.status = "awaiting-media";
    this.setState({ importSession: { ...session } });
  }

  /** 用户已查看来源并确认开始合并（可在提供匹配媒体后调用） */
  async confirmImport(): Promise<void> {
    const pkg = this.importPkg;
    const session = this.state.importSession;
    if (!pkg || !session) return;
    if (session.status !== "awaiting-media" && session.status !== "paused")
      return;

    this.importAbort = false;
    session.status = "importing";
    session.error = null;
    this.setState({ importSession: { ...session } });

    try {
      const projectId = pkg.project.id;
      const isNew = session.isNewProject;
      const isRedacted = pkg.packageKind === "redacted";

      // 确定本次导入实际写入的事件集合。
      // 暂停后续传时复用首次合成的事件（脱敏包的合成事件 ID 必须稳定，否则会重复写入）。
      let eventsToImport: ProjectEvent[];
      if (this.importEvents) {
        eventsToImport = this.importEvents;
      } else if (isRedacted) {
        // 脱敏包：将快照批注合成为外部审阅项目的初始事件
        eventsToImport = this.synthesizeRedactedProjectEvents(
          pkg as RedactedReviewPackagePayload,
        );
      } else if (this.feedbackBaselineEventIds) {
        // 外部反馈：过滤掉脱敏包派生时合成的基线事件，只保留外部新增/修改。
        // 将反馈事件的向量时钟与快照尖端时钟合并，使它们因果接续在快照之后，
        // 避免与原始创建事件误判为并发；外部实例对同一批注的并发修改仍会被正确检测为冲突。
        const baselineIds = this.feedbackBaselineEventIds;
        const tipClock = this.feedbackTipVclock;
        eventsToImport = (pkg as FullReviewPackagePayload).events
          .filter((e) => !baselineIds.has(e.id))
          .map((e) =>
            e.vclock && tipClock
              ? { ...e, vclock: mergeClocks(tipClock, e.vclock) }
              : e,
          );
      } else {
        eventsToImport = (pkg as FullReviewPackagePayload).events;
      }
      this.importEvents = eventsToImport;
      session.totalEvents = eventsToImport.length;

      // 新目标项目：先建立项目记录（无媒体），再导入事件。
      // 暂停后续传时项目可能已创建，需跳过避免覆盖已写入的事件。
      if (isNew) {
        let projectAlreadyExists = false;
        try {
          await this.adapter.loadProject(projectId);
          projectAlreadyExists = true;
        } catch {
          projectAlreadyExists = false;
        }

        if (!projectAlreadyExists) {
          const baseMeta: ProjectMeta = isRedacted
            ? {
                ...(pkg as RedactedReviewPackagePayload).project,
                mediaPersisted: false,
                lastPackageId: pkg.packageId,
                baseSnapshotId: pkg.baseSnapshotId,
                derivedFromRedactedPackageId: pkg.packageId,
                updatedAt: Date.now(),
              }
            : {
                ...(pkg as FullReviewPackagePayload).project,
                mediaPersisted: false,
                lastPackageId: pkg.packageId,
                baseSnapshotId: pkg.baseSnapshotId,
                updatedAt: Date.now(),
              };
          const createEvent = eventsToImport.find(
            (e) => e.type === "project-created",
          );
          if (createEvent) {
            await this.adapter.createProject(baseMeta, createEvent, null);
          } else {
            const synthetic: ProjectEvent = {
              id: createStableId(),
              seq: 0,
              instanceId: this.instanceId,
              baseSeq: 0,
              wallClock: Date.now(),
              vclock: incrementClock({}, this.instanceId),
              type: "project-created",
              meta: baseMeta,
            };
            await this.adapter.createProject(baseMeta, synthetic, null);
          }
        }
      }

      await this.runImportBatches(projectId);

      if (this.importAbort) {
        // 用户暂停：保留进度记录，等待 resume
        await this.persistImportRecord(
          pkg,
          projectId,
          session.appliedEvents,
          "paused",
        );
        session.status = "paused";
        this.setState({ importSession: { ...session } });
        return;
      }

      // 导入完成：检测冲突
      const loaded = await this.adapter.loadProject(projectId);
      const conflicts = detectConflicts(loaded.events);
      await this.persistImportRecord(
        pkg,
        projectId,
        eventsToImport.length,
        conflicts.length > 0 ? "paused" : "complete",
      );

      this.knownSeq = loaded.events.reduce((m, e) => Math.max(m, e.seq), 0);
      const reduced = reduceEvents(loaded.events);
      this.currentClock = reduced.clock;
      // 记录谱系：导入的包成为本项目已知的最新包；
      // 外部反馈不改变项目的 baseSnapshotId（已批准快照不可变）
      const metaChanges: Partial<ProjectMeta> = {
        lastPackageId: pkg.packageId,
      };
      if (!session.isExternalFeedback) {
        metaChanges.baseSnapshotId = reduced.meta?.baseSnapshotId ?? null;
      }
      await this.adapter.updateMeta(projectId, metaChanges);
      await this.refreshProjectList();

      if (conflicts.length > 0) {
        session.status = "conflicts";
        session.conflicts = conflicts;
        session.appliedEvents = eventsToImport.length;
        // 同步到全局冲突状态，使 resolveConflict 可直接工作
        this.setState({ importSession: { ...session }, conflicts });
      } else {
        session.status = "done";
        session.appliedEvents = eventsToImport.length;
        session.conflicts = [];
        this.setState({ importSession: { ...session }, conflicts: [] });
        // 若导入的正是当前打开的项目，刷新其状态
        if (this.state.currentProjectId === projectId) {
          const reloaded = await this.adapter.loadProject(projectId);
          this.applyLoadedProject(reloaded);
        }
        this.broadcast({
          type: "project-changed",
          projectId,
          fromInstance: this.instanceId,
        });
      }
    } catch (err) {
      const isQuota = isQuotaExceeded(err);
      session.status = "paused";
      session.error = isQuota
        ? "本地存储空间不足，已暂停。请清理空间后点击「继续」。已写入的事件不会丢失。"
        : describeError(err);
      this.setState({ importSession: { ...session } });
      if (this.importPkg) {
        await this.persistImportRecord(
          this.importPkg,
          this.importPkg.project.id,
          session.appliedEvents,
          "paused",
        ).catch(() => {});
      }
    }
  }

  /**
   * 分批写入包内新事件，支持暂停。每批原子写入，失败则整批回滚。
   * 通过事件 ID 去重，保证幂等。
   */
  private async runImportBatches(projectId: string): Promise<void> {
    const session = this.state.importSession;
    if (!session) return;
    const sourceEvents = this.importEvents ?? [];

    const existingIds = await this.adapter.existingEventIds(projectId);
    const newEvents = sourceEvents.filter((e) => !existingIds.has(e.id));

    // 幂等：所有事件都已存在
    if (newEvents.length === 0) {
      session.appliedEvents = sourceEvents.length;
      this.setState({ importSession: { ...session } });
      return;
    }

    // 跳过之前批次已应用的（断点续传）：按已存在 ID 再过滤一次
    const alreadyApplied = await this.adapter.existingEventIds(projectId);
    const pending = newEvents.filter((e) => !alreadyApplied.has(e.id));

    let applied = sourceEvents.length - pending.length;
    session.appliedEvents = applied;
    session.totalEvents = sourceEvents.length;

    for (let i = 0; i < pending.length; i += IMPORT_BATCH_SIZE) {
      if (this.importAbort) return;
      const batch = pending.slice(i, i + IMPORT_BATCH_SIZE);
      // 导入的事件保留其原始 vclock；seq 由适配器重新分配
      const eventsToAppend: ProjectEvent[] = batch.map((e) => ({
        ...e,
        seq: 0,
      }));
      await this.adapter.appendEvents(projectId, eventsToAppend);
      applied += batch.length;
      session.appliedEvents = applied;
      this.setState({ importSession: { ...session } });
      // 让出事件循环，使 UI 可响应暂停操作
      await new Promise((r) => setTimeout(r, 0));
    }
    session.appliedEvents = sourceEvents.length;
  }

  private async persistImportRecord(
    pkg: ReviewPackage,
    projectId: string,
    appliedEvents: number,
    status: ImportRecord["status"],
  ): Promise<void> {
    const totalEvents =
      this.importEvents?.length ??
      (pkg.packageKind === "redacted"
        ? (pkg as RedactedReviewPackagePayload).annotations.length + 1
        : (pkg as FullReviewPackagePayload).events.length);
    const record: ImportRecord = {
      packageId: pkg.packageId,
      projectId,
      status,
      totalEvents,
      appliedEvents,
      source: pkg.source,
      projectName: pkg.project.name,
      mediaFingerprint: pkg.mediaFingerprint,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await this.adapter.putImport(record);
  }

  pauseImport(): void {
    if (this.state.importSession?.status === "importing") {
      this.importAbort = true;
    }
  }

  async resumeImport(): Promise<void> {
    const session = this.state.importSession;
    if (!session || !this.importPkg) return;
    if (session.status !== "paused") return;
    await this.confirmImport();
  }

  /** 用户在导入期间提供了本地媒体文件，校验指纹后链接到目标项目 */
  async provideImportMedia(file: File): Promise<"match" | "mismatch"> {
    const session = this.state.importSession;
    if (!session || !session.fingerprint) return "mismatch";
    const fp = await computeMediaFingerprint(file, {
      name: file.name,
      type: file.type,
    });
    if (!fingerprintMatches(fp, session.fingerprint)) {
      session.fingerprintMatch = "mismatch";
      this.setState({ importSession: { ...session } });
      return "mismatch";
    }
    // 项目可能已创建（暂停后续传时），也可能尚未创建
    const projectExists = this.state.projectList.some(
      (p) => p.id === session.projectId,
    );
    if (projectExists) {
      await this.adapter.putMedia(session.projectId!, file);
    }
    session.fingerprintMatch = "match";
    this.setState({ importSession: { ...session } });
    await this.refreshProjectList();
    return "match";
  }

  /** 冲突解决完成后，标记导入完成 */
  async finishImportAfterConflicts(): Promise<void> {
    const session = this.state.importSession;
    if (!session) return;
    if (this.importPkg) {
      await this.adapter.putImport({
        packageId: this.importPkg.packageId,
        projectId: session.projectId!,
        status: "complete",
        totalEvents: session.totalEvents,
        appliedEvents: session.totalEvents,
        source: session.source!,
        projectName: session.projectName,
        mediaFingerprint: session.fingerprint!,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
    this.importPkg = null;
    this.importAbort = false;
    this.feedbackBaselineEventIds = null;
    this.feedbackTipVclock = null;
    this.importEvents = null;
    this.setState({ importSession: null });
    if (session.projectId) {
      await this.openProject(session.projectId);
    }
  }

  cancelImport(): void {
    this.importAbort = true;
    this.importPkg = null;
    this.feedbackBaselineEventIds = null;
    this.feedbackTipVclock = null;
    this.importEvents = null;
    if (this.state.importSession) {
      const pkgId = this.state.importSession.packageId;
      void this.adapter.deleteImport(pkgId).catch(() => {});
    }
    this.setState({ importSession: null });
  }

  /** 打开刚导入完成的项目 */
  async openImportedProject(): Promise<void> {
    const session = this.state.importSession;
    if (!session?.projectId) return;
    this.importPkg = null;
    this.feedbackBaselineEventIds = null;
    this.feedbackTipVclock = null;
    this.importEvents = null;
    this.setState({ importSession: null });
    await this.openProject(session.projectId);
  }

  async dispose(): Promise<void> {
    if (this.playbackTimer) clearTimeout(this.playbackTimer);
    await this.flush().catch(() => {});
    this.releaseMediaUrl();
    this._shutdownChannel();
    await this.adapter.close();
  }
}

function validateRange(startUs: Microseconds, endUs: Microseconds): void {
  if (compareUs(startUs, endUs) > 0) {
    throw new RangeError(`批注区间无效：起点 ${startUs}µs 晚于终点 ${endUs}µs`);
  }
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function describeError(err: unknown): string {
  if (err instanceof QuotaExceededStorageError) return err.message;
  if (err instanceof StorageError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

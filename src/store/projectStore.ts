import type {
  Annotation,
  AnnotationStatus,
  ApprovalSnapshot,
  FingerprintMatch,
  ImportRecord,
  ImportSession,
  LoadedProject,
  Microseconds,
  Project,
  ProjectEvent,
  ProjectMeta,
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
  computeMediaFingerprint,
  fingerprintMatches,
  parseAndVerifyPackage,
  safePackageFileName,
  downloadJson,
  type PackageSummary,
} from "../transport/package";
import { detectConflicts, type Conflict } from "./conflict";
import { reduceEvents } from "./reducer";
import { analyzeBranchMerge, diffCurrentVsSnapshot } from "./version";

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
  ): Promise<ReviewPackage> {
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
    return {
      status: "verifying",
      packageId: pkg.packageId,
      parentPackageId: pkg.parentPackageId,
      baseSnapshotId: pkg.baseSnapshotId,
      source: summary.source,
      projectName: summary.project.name,
      projectId: summary.project.id,
      totalEvents: summary.eventCount,
      appliedEvents: 0,
      fingerprint: summary.mediaFingerprint,
      fingerprintMatch,
      conflicts: [],
      error: null,
      isNewProject,
      branchAnalysis: null,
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

    // 幂等：该包已完整导入过
    const existing = await this.adapter.getImport(pkg.packageId);
    if (existing?.status === "complete") {
      const session: ImportSession = {
        status: "done",
        packageId: pkg.packageId,
        parentPackageId: pkg.parentPackageId,
        baseSnapshotId: pkg.baseSnapshotId,
        source: summary.source,
        projectName: summary.project.name,
        projectId: existing.projectId,
        totalEvents: summary.eventCount,
        appliedEvents: existing.totalEvents,
        fingerprint: summary.mediaFingerprint,
        fingerprintMatch: "match",
        conflicts: [],
        error: null,
        isNewProject: false,
        branchAnalysis: null,
      };
      this.setState({ importSession: session });
      await this.refreshProjectList();
      return;
    }

    // 确定目标项目是否已存在
    const projectExists = this.state.projectList.some(
      (p) => p.id === pkg.project.id,
    );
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

    // 分支分析：若目标项目已存在，识别共同祖先与分叉
    if (projectExists) {
      try {
        const loaded = await this.adapter.loadProject(pkg.project.id);
        const reduced = reduceEvents(loaded.events);
        const snapshotTipMap = new Map<string, string>();
        for (const s of reduced.snapshots) {
          snapshotTipMap.set(s.snapshotId, s.tipEventId);
        }
        const currentSnapshot =
          [...reduced.snapshots].reverse().find((s) => !s.withdrawn) ?? null;
        session.branchAnalysis = analyzeBranchMerge(loaded.events, pkg.events, {
          baseSnapshotId: pkg.baseSnapshotId,
          currentSnapshotId: currentSnapshot?.snapshotId ?? null,
          snapshotTipBySnapshotId: snapshotTipMap,
        });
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

      // 新目标项目：先建立项目记录（无媒体），再导入事件
      if (isNew) {
        const meta: ProjectMeta = {
          ...pkg.project,
          mediaPersisted: false,
          lastPackageId: pkg.packageId,
          baseSnapshotId: pkg.baseSnapshotId,
          updatedAt: Date.now(),
        };
        const createEvent = pkg.events.find(
          (e) => e.type === "project-created",
        );
        if (createEvent) {
          await this.adapter.createProject(meta, createEvent, null);
        } else {
          // 包内没有创建事件则合成一条
          const synthetic: ProjectEvent = {
            id: createStableId(),
            seq: 0,
            instanceId: this.instanceId,
            baseSeq: 0,
            wallClock: Date.now(),
            vclock: incrementClock({}, this.instanceId),
            type: "project-created",
            meta,
          };
          await this.adapter.createProject(meta, synthetic, null);
        }
      }

      await this.runImportBatches(pkg, projectId);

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
        session.totalEvents,
        conflicts.length > 0 ? "paused" : "complete",
      );

      this.knownSeq = loaded.events.reduce((m, e) => Math.max(m, e.seq), 0);
      const reduced = reduceEvents(loaded.events);
      this.currentClock = reduced.clock;
      // 记录谱系：导入的包成为本项目已知的最新包
      await this.adapter.updateMeta(projectId, {
        lastPackageId: pkg.packageId,
        baseSnapshotId: reduced.meta?.baseSnapshotId ?? null,
      });
      await this.refreshProjectList();

      if (conflicts.length > 0) {
        session.status = "conflicts";
        session.conflicts = conflicts;
        session.appliedEvents = session.totalEvents;
        // 同步到全局冲突状态，使 resolveConflict 可直接工作
        this.setState({ importSession: { ...session }, conflicts });
      } else {
        session.status = "done";
        session.appliedEvents = session.totalEvents;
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
  private async runImportBatches(
    pkg: ReviewPackage,
    projectId: string,
  ): Promise<void> {
    const session = this.state.importSession;
    if (!session) return;

    const existingIds = await this.adapter.existingEventIds(projectId);
    const newEvents = pkg.events.filter((e) => !existingIds.has(e.id));

    // 幂等：所有事件都已存在
    if (newEvents.length === 0) {
      session.appliedEvents = pkg.events.length;
      this.setState({ importSession: { ...session } });
      return;
    }

    // 跳过之前批次已应用的（断点续传）：按已存在 ID 再过滤一次
    const alreadyApplied = await this.adapter.existingEventIds(projectId);
    const pending = newEvents.filter((e) => !alreadyApplied.has(e.id));

    let applied = pkg.events.length - pending.length;
    session.appliedEvents = applied;
    session.totalEvents = pkg.events.length;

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
    session.appliedEvents = pkg.events.length;
  }

  private async persistImportRecord(
    pkg: ReviewPackage,
    projectId: string,
    appliedEvents: number,
    status: ImportRecord["status"],
  ): Promise<void> {
    const record: ImportRecord = {
      packageId: pkg.packageId,
      projectId,
      status,
      totalEvents: pkg.events.length,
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
    this.setState({ importSession: null });
    if (session.projectId) {
      await this.openProject(session.projectId);
    }
  }

  cancelImport(): void {
    this.importAbort = true;
    this.importPkg = null;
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

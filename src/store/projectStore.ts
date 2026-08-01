import type {
  Annotation,
  AnnotationStatus,
  LoadedProject,
  Microseconds,
  Project,
  ProjectEvent,
  ProjectMeta,
} from '../types';
import { createInstanceId, createStableId } from '../lib/id';
import { compareUs, toUs } from '../lib/time';
import type { StorageAdapter } from '../storage/adapter';
import { isQuotaExceeded, QuotaExceededStorageError, StorageError } from '../storage/errors';
import { detectConflicts, type Conflict } from './conflict';
import { reduceEvents } from './reducer';

export type StoreKind = 'video' | 'audio';

export interface NewProjectInput {
  name: string;
  mediaKind: StoreKind;
  file: File;
}

function fallbackProjectName(file: File): string {
  return file.name.replace(/\.[^.]+$/, '') || '未命名项目';
}

export interface NewAnnotationInput {
  startUs: Microseconds;
  endUs: Microseconds;
  author: string;
  tags: string[];
  note: string;
}

export type StoreErrorKind = 'quota' | 'not-found' | 'fatal';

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
}

const BROADCAST_CHANNEL = 'media-review-desk-sync';

type BroadcastMessage =
  | { type: 'project-changed'; projectId: string; fromInstance: string }
  | { type: 'project-created'; fromInstance: string }
  | { type: 'project-deleted'; projectId: string; fromInstance: string };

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
  };

  private listeners = new Set<Listener>();
  private readonly instanceId = createInstanceId();
  private knownSeq = 0;
  private channel: BroadcastChannel | null = null;
  private suppressBroadcast = false;

  constructor(private readonly adapter: StorageAdapter) {
    if (typeof BroadcastChannel !== 'undefined') {
      this.channel = new BroadcastChannel(BROADCAST_CHANNEL);
      this.channel.onmessage = (ev: MessageEvent<BroadcastMessage>) => this.onBroadcast(ev.data);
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
    if (msg.type === 'project-created') {
      void this.refreshProjectList();
    } else if (msg.type === 'project-deleted') {
      void this.refreshProjectList();
      if (this.state.currentProjectId === msg.projectId) {
        this.closeProject();
      }
    } else if (msg.type === 'project-changed') {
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
        error: { kind: 'fatal', message: describeError(err) },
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
      createdAt: now,
      updatedAt: now,
    };
    const event: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: 0,
      wallClock: now,
      type: 'project-created',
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
            '本地存储空间不足，媒体文件未持久化。当前可继续审阅，但关闭页面后需要重新选择媒体文件。',
        });
        this.broadcast({ type: 'project-created', fromInstance: this.instanceId });
        await this.openProject(id);
        return id;
      }
      throw err;
    }

    await this.refreshProjectList();
    this.setState({ processing: false });
    this.broadcast({ type: 'project-created', fromInstance: this.instanceId });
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
          kind: err instanceof StorageError && err.name === 'NotFoundStorageError' ? 'not-found' : 'fatal',
          message: describeError(err),
        },
      });
    }
  }

  private applyLoadedProject(loaded: LoadedProject): void {
    this.knownSeq = loaded.events.reduce((m, e) => Math.max(m, e.seq), 0);
    const reduced = reduceEvents(loaded.events);
    const conflicts = detectConflicts(loaded.events);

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

    this.setState({
      project,
      conflicts,
      mediaUrl,
      mediaMissing,
      currentProjectId: meta.id,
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
    this.setState({
      currentProjectId: null,
      project: null,
      conflicts: [],
      mediaUrl: null,
      mediaMissing: false,
      error: null,
      warning: null,
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.adapter.deleteProject(projectId);
    if (this.state.currentProjectId === projectId) {
      this.closeProject();
    }
    await this.refreshProjectList();
    this.broadcast({ type: 'project-deleted', projectId, fromInstance: this.instanceId });
  }

  /** 媒体失效后重新链接本地文件 */
  async relinkMedia(file: File): Promise<void> {
    if (!this.state.currentProjectId) throw new Error('没有打开的项目');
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
        this.setState({ project: { ...this.state.project, meta: updatedMeta } });
      }
      this.broadcast({
        type: 'project-changed',
        projectId: this.state.currentProjectId,
        fromInstance: this.instanceId,
      });
    } catch (err) {
      this.setState({
        processing: false,
        error: { kind: isQuotaExceeded(err) ? 'quota' : 'fatal', message: describeError(err) },
      });
    }
  }

  async setDuration(durationUs: Microseconds): Promise<void> {
    if (!this.state.currentProjectId || !this.state.project) return;
    if (this.state.project.meta.durationUs === durationUs) return;
    const event: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock: Date.now(),
      type: 'project-meta-updated',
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
  private playbackFlush: { promise: Promise<void>; resolve: () => void } | null = null;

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
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock: Date.now(),
      type: 'playback-moved',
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
      throw new Error('没有打开的项目');
    }
    validateRange(input.startUs, input.endUs);
    const now = Date.now();
    const annotation: Annotation = {
      id: createStableId(),
      startUs: toUs(input.startUs),
      endUs: toUs(input.endUs),
      author: input.author.trim() || '匿名',
      status: 'open',
      tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
      note: input.note,
      createdAt: now,
      updatedAt: now,
    };
    const event: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock: now,
      type: 'annotation-created',
      annotation,
    };
    await this.appendAndApply(event);
    return annotation.id;
  }

  async updateAnnotation(
    id: string,
    changes: Partial<
      Pick<Annotation, 'startUs' | 'endUs' | 'author' | 'status' | 'tags' | 'note'>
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
      normalized.tags = [...new Set(normalized.tags.map((t) => t.trim()).filter(Boolean))];
    }

    const event: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock: Date.now(),
      type: 'annotation-updated',
      annotationId: id,
      changes: normalized,
    };
    await this.appendAndApply(event);
  }

  async setAnnotationStatus(id: string, status: AnnotationStatus): Promise<void> {
    await this.updateAnnotation(id, { status });
  }

  async deleteAnnotation(id: string): Promise<void> {
    const event: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock: Date.now(),
      type: 'annotation-deleted',
      annotationId: id,
    };
    await this.appendAndApply(event);
  }

  /**
   * 解决冲突：保留 keptEventId 对应的版本，丢弃其余并发事件。
   */
  async resolveConflict(annotationId: string, keptEventId: string): Promise<void> {
    const conflict = this.state.conflicts.find((c) => c.annotationId === annotationId);
    if (!conflict) return;
    const droppedEventIds = conflict.events
      .filter((e) => e.id !== keptEventId)
      .map((e) => e.id);

    const event: ProjectEvent = {
      id: createStableId(),
      seq: 0,
      instanceId: this.instanceId,
      baseSeq: this.knownSeq,
      wallClock: Date.now(),
      type: 'conflict-resolved',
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
    if (!this.state.currentProjectId) throw new Error('没有打开的项目');
    const projectId = this.state.currentProjectId;
    try {
      const assignedSeq = await this.adapter.appendEvent(projectId, event);
      this.knownSeq = assignedSeq;
      await this.reloadCurrentProject();
      await this.refreshProjectList();
      if (!options.skipBroadcast) {
        this.broadcast({ type: 'project-changed', projectId, fromInstance: this.instanceId });
      }
    } catch (err) {
      if (isQuotaExceeded(err)) {
        this.setState({ error: { kind: 'quota', message: describeError(err) } });
      } else {
        this.setState({ error: { kind: 'fatal', message: describeError(err) } });
      }
      throw err;
    }
  }

  private async reloadCurrentProject(): Promise<void> {
    if (!this.state.currentProjectId) return;
    const loaded = await this.adapter.loadProject(this.state.currentProjectId);
    this.applyLoadedProject(loaded);
  }

  /** 仅供测试：关闭广播通道 */
  _shutdownChannel(): void {
    this.channel?.close();
    this.channel = null;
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

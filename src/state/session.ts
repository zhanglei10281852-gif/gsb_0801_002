/**
 * 项目会话：把存储适配器、跨窗口同步与播放位置持久化编排起来，
 * 以 useSyncExternalStore 的形式向 React 暴露不可变快照。
 */

import { getTabId } from '../lib/ids';
import { sha256HexOfBlob } from '../lib/hash';
import { cmpUs, wallClockNowUs, type Micros } from '../lib/time';
import type {
  Annotation,
  AnnotationStatus,
  Approval,
  Conflict,
  Op,
  Project,
  ProjectSnapshot,
} from '../lib/types';
import { PersistError } from '../lib/types';
import type { StorageAdapter } from '../storage/adapter';
import type { ReviewPackage } from '../transfer/package';
import { TabSync } from '../sync/tabSync';

export type SessionStatus =
  | 'loading' // 首次打开：恢复日志 + 读快照 + 解码媒体
  | 'ready'
  | 'media-invalid' // 媒体 blob 缺失或无法解码
  | 'storage-full' // 配额不足
  | 'error';

export interface AnnotationDraft {
  id?: string; // 有 id = 修改；无 id = 新建（由适配器分配）
  startUs: Micros;
  endUs: Micros;
  author: string;
  status: AnnotationStatus;
  tags: string[];
  note: string;
}

export interface SessionState {
  status: SessionStatus;
  error: string | null;
  project: Project | null;
  annotations: Annotation[];
  conflicts: Conflict[];
  approvals: Approval[];
  mediaUrl: string | null;
  restoredPositionUs: Micros | null;
  tabId: string;
}

const initialState: SessionState = {
  status: 'loading',
  error: null,
  project: null,
  annotations: [],
  conflicts: [],
  approvals: [],
  mediaUrl: null,
  restoredPositionUs: null,
  tabId: getTabId(),
};

export class ReviewSession {
  private state: SessionState = initialState;
  private listeners = new Set<() => void>();
  private sync: TabSync | null = null;
  private lastSeq = 0;
  private playbackTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;

  constructor(
    private readonly adapter: StorageAdapter,
    private readonly projectId: string,
  ) {}

  readonly tabId = this.state.tabId;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getState = (): SessionState => this.state;

  private set(patch: Partial<SessionState>): void {
    if (this.destroyed) return;
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** 打开项目：崩溃恢复 → 快照 → 媒体 blob → 订阅跨窗口 op。 */
  async open(): Promise<void> {
    try {
      const snapshot = await this.adapter.loadProject(this.projectId);
      this.applySnapshot(snapshot);
      this.sync = new TabSync(this.projectId, this.tabId, (op) => void this.handleRemoteOp(op));
      try {
        const blob = await this.adapter.getMediaBlob(this.projectId);
        const mediaUrl = URL.createObjectURL(blob);
        this.set({ mediaUrl, status: 'ready' });
      } catch (err) {
        if (err instanceof PersistError && err.code === 'media-missing') {
          this.set({ status: 'media-invalid' });
        } else {
          throw err;
        }
      }
    } catch (err) {
      this.mapError(err);
    }
  }

  private applySnapshot(snapshot: ProjectSnapshot): void {
    this.lastSeq = snapshot.lastAppliedSeq;
    this.set({
      project: snapshot.project,
      annotations: snapshot.annotations,
      conflicts: snapshot.conflicts,
      approvals: snapshot.approvals,
      restoredPositionUs: snapshot.playback?.positionUs ?? null,
    });
  }

  private mapError(err: unknown): void {
    if (err instanceof PersistError && err.code === 'quota-exceeded') {
      this.set({ status: 'storage-full', error: err.message });
    } else {
      this.set({ status: 'error', error: err instanceof Error ? err.message : String(err) });
    }
  }

  // ---------- 批注修改 ----------

  async putAnnotation(draft: AnnotationDraft): Promise<void> {
    const project = this.state.project;
    if (!project) return;
    try {
      const existing = draft.id
        ? this.state.annotations.find((a) => a.id === draft.id)
        : undefined;
      const id = draft.id ?? (await this.adapter.allocateAnnotationId(this.projectId));
      const annotation: Annotation = {
        id,
        projectId: this.projectId,
        startUs: draft.startUs,
        endUs: draft.endUs,
        author: draft.author,
        status: draft.status,
        tags: draft.tags,
        note: draft.note,
        rev: existing?.rev ?? 0,
        updatedAtUs: wallClockNowUs(),
        deleted: false,
      };
      const result = await this.adapter.localMutate(
        this.projectId,
        this.tabId,
        'annotation.put',
        annotation,
        existing?.rev ?? null,
      );
      this.ingestResult(result.op, result);
    } catch (err) {
      this.mapError(err);
    }
  }

  async deleteAnnotation(id: string): Promise<void> {
    const existing = this.state.annotations.find((a) => a.id === id);
    if (!existing) return;
    try {
      const result = await this.adapter.localMutate(
        this.projectId,
        this.tabId,
        'annotation.delete',
        { id },
        existing.rev,
      );
      this.ingestResult(result.op, result);
    } catch (err) {
      this.mapError(err);
    }
  }

  async renameProject(name: string): Promise<void> {
    if (!this.state.project) return;
    try {
      const result = await this.adapter.localMutate(
        this.projectId,
        this.tabId,
        'project.update',
        { id: this.projectId, name },
        null,
      );
      this.ingestResult(result.op, result);
    } catch (err) {
      this.mapError(err);
    }
  }

  // ---------- 审批 ----------

  async deriveSanitizedPackage(approvalId: string): Promise<ReviewPackage> {
    const { buildSanitizedPackage } = await import('../transfer/sanitize');
    return buildSanitizedPackage(approvalId, this.adapter);
  }

  async createApproval(input: { label: string; approver: string; note: string }): Promise<void> {
    try {
      const result = await this.adapter.createApproval(this.projectId, this.tabId, input);
      this.ingestResult(result.op, result);
    } catch (err) {
      this.mapError(err);
    }
  }

  async withdrawApproval(approvalId: string): Promise<void> {
    try {
      const result = await this.adapter.withdrawApproval(this.projectId, this.tabId, approvalId);
      this.ingestResult(result.op, result);
    } catch (err) {
      this.mapError(err);
    }
  }

  // ---------- 冲突 ----------

  async resolveConflict(
    conflictId: string,
    resolution: { choice: 'local' | 'incoming' } | { choice: 'merged'; annotation: Annotation },
  ): Promise<void> {
    try {
      const result = await this.adapter.resolveConflict(conflictId, this.tabId, resolution);
      this.set({ conflicts: this.state.conflicts.filter((c) => c.id !== conflictId) });
      this.ingestResult(result.op, result);
    } catch (err) {
      this.mapError(err);
    }
  }

  // ---------- 远程 op ----------

  private async handleRemoteOp(op: Op): Promise<void> {
    if (op.seq <= this.lastSeq) return; // 已通过补齐流程处理
    await this.applyRemoteAndTrack(op);
  }

  private async applyRemoteAndTrack(op: Op): Promise<void> {
    try {
      const result = await this.adapter.applyRemoteOp(op);
      this.lastSeq = Math.max(this.lastSeq, op.seq);
      this.ingestResult(op, result, /* isRemote */ true);
    } catch (err) {
      this.mapError(err);
    }
  }

  /** 窗口重新聚焦：拉取可能错过的 op（BroadcastChannel 在休眠时不保证送达）。 */
  async catchUp(): Promise<void> {
    try {
      const ops = await this.adapter.appliedOpsSince(this.projectId, this.lastSeq);
      for (const op of ops) {
        if (op.tabId === this.tabId) {
          this.lastSeq = Math.max(this.lastSeq, op.seq);
          continue;
        }
        await this.applyRemoteAndTrack(op);
      }
    } catch (err) {
      this.mapError(err);
    }
  }

  private ingestResult(
    op: Op,
    result: { applied: boolean; conflict: Conflict | null },
    isRemote = false,
  ): void {
    if (!isRemote) this.sync?.publish(op);
    if (result.conflict) {
      const others = this.state.conflicts.filter((c) => c.id !== result.conflict!.id);
      this.set({ conflicts: [...others, result.conflict] });
      return;
    }
    if (!result.applied) return;
    if (op.kind === 'annotation.put') {
      const ann = op.payload as Annotation;
      const applied = { ...ann, rev: op.seq };
      const rest = this.state.annotations.filter((a) => a.id !== ann.id);
      const annotations = [...rest, applied].sort((x, y) => cmpUs(x.startUs, y.startUs));
      this.set({ annotations });
    } else if (op.kind === 'annotation.delete') {
      const { id } = op.payload as { id: string };
      this.set({ annotations: this.state.annotations.filter((a) => a.id !== id) });
    } else if (op.kind === 'project.update' && this.state.project) {
      const patch = op.payload as { name?: string };
      this.set({ project: { ...this.state.project, name: patch.name ?? this.state.project.name } });
    } else if (op.kind === 'approval.create') {
      const approval = op.payload as Approval;
      if (!this.state.approvals.some((a) => a.id === approval.id)) {
        this.set({ approvals: [...this.state.approvals, { ...approval, status: 'active' }] });
      }
    } else if (op.kind === 'approval.withdraw') {
      const { id } = op.payload as { id: string };
      this.set({
        approvals: this.state.approvals.map((a) =>
          a.id === id
            ? { ...a, status: 'withdrawn', withdrawnAtUs: op.createdAtUs, withdrawnBy: op.tabId }
            : a,
        ),
      });
    }
  }

  // ---------- 媒体 ----------

  /** 媒体失效后由用户重新选择同一文件；有指纹记录时强制校验。 */
  async replaceMedia(file: File): Promise<void> {
    try {
      const expected = this.state.project?.mediaSha256;
      if (expected) {
        const actual = await sha256HexOfBlob(file);
        if (actual !== expected) {
          this.set({
            status: 'media-invalid',
            error: '媒体指纹不匹配：这不是该项目使用的原始文件，请重新选择。',
          });
          return;
        }
      }
      await this.adapter.replaceMediaBlob(this.projectId, file);
      if (this.state.mediaUrl) URL.revokeObjectURL(this.state.mediaUrl);
      this.set({ mediaUrl: URL.createObjectURL(file), status: 'ready', error: null });
    } catch (err) {
      this.mapError(err);
    }
  }

  markMediaInvalid(): void {
    this.set({ status: 'media-invalid' });
  }

  // ---------- 播放位置 ----------

  savePlayback(positionUs: Micros): void {
    if (this.playbackTimer) clearTimeout(this.playbackTimer);
    this.playbackTimer = setTimeout(() => {
      this.adapter
        .savePlayback({
          projectId: this.projectId,
          positionUs,
          updatedAtUs: wallClockNowUs(),
        })
        .catch((err) => this.mapError(err));
    }, 500);
  }

  destroy(): void {
    this.destroyed = true;
    this.sync?.close();
    if (this.playbackTimer) clearTimeout(this.playbackTimer);
    if (this.state.mediaUrl) URL.revokeObjectURL(this.state.mediaUrl);
  }
}

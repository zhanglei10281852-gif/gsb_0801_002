/**
 * 存储核心：在低层事务后端之上实现 WAL（操作日志）、崩溃恢复与并发冲突检测。
 * IndexedDB 与内存后端共用本实现，语义完全一致。
 */

import { randomToken, wallNow } from '../lib/ids';
import { cmpUs, wallClockNowUs } from '../lib/time';
import type {
  Annotation,
  Conflict,
  Op,
  OpKind,
  PlaybackState,
  Project,
  ProjectMeta,
  ProjectSnapshot,
} from '../lib/types';
import { PersistError } from '../lib/types';
import type {
  ApplyResult,
  CreateProjectInput,
  StorageAdapter,
  StorageEstimate,
} from './adapter';
import { STORES, type LowBackend, type LowTx } from './backend';

const ALL = Object.values(STORES);

export class StorageCore implements StorageAdapter {
  constructor(
    private readonly backend: LowBackend,
    private readonly estimateFn?: () => Promise<StorageEstimate | null>,
  ) {}

  async open(): Promise<void> {
    // 后端在构造时完成初始化；保留该方法以满足接口与将来扩展。
  }

  close(): void {
    this.backend.close();
  }

  // ---------- 项目 ----------

  listProjects(): Promise<Project[]> {
    return this.backend.transact([STORES.projects], 'readonly', async (tx) => {
      const all = await tx.getAll<Project>(STORES.projects);
      return all.sort((a, b) => cmpUs(a.createdAtUs, b.createdAtUs));
    });
  }

  async createProject(input: CreateProjectInput, media: Blob, _tabId: string): Promise<Project> {
    const id = `prj_${randomToken(16)}`;
    const now = wallClockNowUs();
    const project: Project = { id, createdAtUs: now, updatedAtUs: now, ...input };
    await this.backend.transact([STORES.projects, STORES.meta], 'readwrite', async (tx) => {
      await tx.put(STORES.projects, id, project);
      const meta: ProjectMeta = { projectId: id, nextOpSeq: 1, nextAnnotationSeq: 1 };
      await tx.put(STORES.meta, id, meta);
    });
    try {
      await this.replaceMediaBlob(id, media);
    } catch (err) {
      // 媒体写入失败（多为配额不足）：回滚项目，避免留下无法使用的空壳。
      await this.deleteProject(id).catch(() => undefined);
      throw err;
    }
    return project;
  }

  async deleteProject(projectId: string): Promise<void> {
    await this.backend.transact(ALL, 'readwrite', async (tx) => {
      await tx.del(STORES.projects, projectId);
      await tx.del(STORES.meta, projectId);
      await tx.del(STORES.media, projectId);
      await tx.del(STORES.playback, projectId);
      const anns = await tx.getAllByProject<Annotation>(STORES.annotations, projectId);
      for (const a of anns) await tx.del(STORES.annotations, a.id);
      const ops = await this.opsOfProject(tx, projectId);
      for (const o of ops) await tx.del(STORES.ops, opKey(projectId, o.seq));
      const conflicts = await tx.getAllByProject<Conflict>(STORES.conflicts, projectId);
      for (const c of conflicts) await tx.del(STORES.conflicts, c.id);
    });
  }

  async loadProject(projectId: string): Promise<ProjectSnapshot> {
    await this.recover(projectId);
    return this.backend.transact(ALL, 'readonly', async (tx) => {
      const project = await tx.get<Project>(STORES.projects, projectId);
      if (!project) throw new PersistError('unknown', `project not found: ${projectId}`);
      const anns = await tx.getAllByProject<Annotation>(STORES.annotations, projectId);
      const conflicts = await tx.getAllByProject<Conflict>(STORES.conflicts, projectId);
      const playback = (await tx.get<PlaybackState>(STORES.playback, projectId)) ?? null;
      const ops = await this.opsOfProject(tx, projectId);
      const lastAppliedSeq = ops.reduce((m, o) => (o.state === 'applied' && o.seq > m ? o.seq : m), 0);
      return {
        project,
        annotations: anns.filter((a) => !a.deleted).sort((x, y) => cmpUs(x.startUs, y.startUs)),
        conflicts: conflicts.filter((c) => !c.resolved),
        playback,
        lastAppliedSeq,
      };
    });
  }

  // ---------- 标识分配 ----------

  allocateAnnotationId(projectId: string): Promise<string> {
    return this.backend.transact([STORES.meta], 'readwrite', async (tx) => {
      const meta = await this.mustMeta(tx, projectId);
      const n = meta.nextAnnotationSeq;
      meta.nextAnnotationSeq = n + 1;
      await tx.put(STORES.meta, projectId, meta);
      return `ann_${n.toString(36)}_${randomToken(4)}`;
    });
  }

  // ---------- WAL ----------

  /** 第一步（独立事务）：分配 seq 并写入 pending op。 */
  appendOp(
    projectId: string,
    tabId: string,
    kind: OpKind,
    payload: unknown,
    baseRev: number | null,
  ): Promise<Op> {
    return this.backend.transact([STORES.meta, STORES.ops], 'readwrite', async (tx) => {
      const meta = await this.mustMeta(tx, projectId);
      const seq = meta.nextOpSeq;
      meta.nextOpSeq = seq + 1;
      await tx.put(STORES.meta, projectId, meta);
      const op: Op = {
        seq,
        projectId,
        tabId,
        kind,
        payload,
        baseRev,
        state: 'pending',
        createdAtUs: wallClockNowUs(),
      };
      await tx.put(STORES.ops, opKey(projectId, seq), op);
      return op;
    });
  }

  /**
   * 第二步（独立事务）：应用 op 并标记 applied。
   * 两步之间崩溃 → recover() 重放；事务保证任意一步内部不会写一半。
   */
  async applyOp(op: Op): Promise<ApplyResult> {
    return this.backend.transact(
      [STORES.ops, STORES.annotations, STORES.conflicts, STORES.projects],
      'readwrite',
      async (tx) => {
        let result: ApplyResult = { applied: true, conflict: null };
        if (op.kind === 'annotation.put') {
          result = await this.applyAnnotationPut(tx, op);
        } else if (op.kind === 'annotation.delete') {
          result = await this.applyAnnotationDelete(tx, op);
        } else if (op.kind === 'project.update') {
          const patch = op.payload as Partial<Project> & { id: string };
          const current = await tx.get<Project>(STORES.projects, op.projectId);
          if (current) {
            await tx.put(STORES.projects, current.id, {
              ...current,
              name: patch.name ?? current.name,
              updatedAtUs: wallClockNowUs(),
            });
          }
        }
        await tx.put(STORES.ops, opKey(op.projectId, op.seq), { ...op, state: 'applied' });
        return result;
      },
    );
  }

  private async applyAnnotationPut(tx: LowTx, op: Op): Promise<ApplyResult> {
    const incoming = op.payload as Annotation;
    const current = await tx.get<Annotation>(STORES.annotations, incoming.id);
    // 幂等：该 op 已被应用过（例如共享存储的窗口又收到广播）→ 直接确认。
    if (current && current.rev >= op.seq) return { applied: true, conflict: null };
    if (this.isConflict(current, op)) {
      const conflict = await this.recordConflict(tx, op, current ?? null, incoming);
      return { applied: false, conflict };
    }
    await tx.put(STORES.annotations, incoming.id, {
      ...incoming,
      rev: op.seq,
      updatedAtUs: wallClockNowUs(),
    });
    return { applied: true, conflict: null };
  }

  private async applyAnnotationDelete(tx: LowTx, op: Op): Promise<ApplyResult> {
    const { id } = op.payload as { id: string };
    const current = await tx.get<Annotation>(STORES.annotations, id);
    if (current && current.rev >= op.seq) return { applied: true, conflict: null };
    if (this.isConflict(current, op)) {
      const tombstone: Annotation = { ...current!, deleted: true };
      const conflict = await this.recordConflict(tx, op, tombstone, tombstone);
      return { applied: false, conflict };
    }
    if (current) {
      // 墓碑：保留 id 与 rev，防止被并发/迟到的 op 复活，也保证 id 永不复用。
      await tx.put(STORES.annotations, id, {
        ...current,
        deleted: true,
        rev: op.seq,
        updatedAtUs: wallClockNowUs(),
      });
    }
    return { applied: true, conflict: null };
  }

  /** 写入方基线与当前版本不一致 → 并发修改，必须显式冲突而非覆盖。 */
  private isConflict(current: Annotation | undefined, op: Op): boolean {
    if (!current) {
      // 创建类操作（baseRev=null）不冲突；基于某版本的修改找不到该版本 → 冲突。
      return op.baseRev !== null;
    }
    // 基于最新版本（含墓碑）的写入干净应用；任何过期基线都是冲突。
    return current.rev !== op.baseRev;
  }

  private async recordConflict(
    tx: LowTx,
    op: Op,
    current: Annotation | null,
    incoming: Annotation,
  ): Promise<Conflict> {
    const annotationId = incoming.id;
    const fallback: Annotation = current ?? { ...incoming, deleted: true };
    const conflict: Conflict = {
      id: `cft_${annotationId}`,
      projectId: op.projectId,
      annotationId,
      local: fallback,
      incoming,
      incomingOpSeq: op.seq,
      incomingTabId: op.tabId,
      createdAtUs: wallNow(),
      resolved: false,
    };
    await tx.put(STORES.conflicts, conflict.id, conflict);
    return conflict;
  }

  async localMutate(
    projectId: string,
    tabId: string,
    kind: OpKind,
    payload: unknown,
    baseRev: number | null,
  ): Promise<{ op: Op } & ApplyResult> {
    const op = await this.appendOp(projectId, tabId, kind, payload, baseRev);
    const result = await this.applyOp(op);
    return { op, ...result };
  }

  applyRemoteOp(op: Op): Promise<ApplyResult> {
    return this.applyOp(op);
  }

  /** 崩溃恢复：把仍处 pending 的 op 依序重放。幂等，可重复执行。 */
  async recover(projectId: string): Promise<Op[]> {
    const pending = await this.backend.transact([STORES.ops], 'readonly', async (tx) => {
      const ops = await this.opsOfProject(tx, projectId);
      return ops.filter((o) => o.state === 'pending').sort((a, b) => a.seq - b.seq);
    });
    for (const op of pending) {
      await this.applyOp(op);
    }
    return pending;
  }

  appliedOpsSince(projectId: string, seq: number): Promise<Op[]> {
    return this.backend.transact([STORES.ops], 'readonly', async (tx) => {
      const ops = await this.opsOfProject(tx, projectId);
      return ops.filter((o) => o.state === 'applied' && o.seq > seq).sort((a, b) => a.seq - b.seq);
    });
  }

  // ---------- 冲突处理 ----------

  async resolveConflict(
    conflictId: string,
    tabId: string,
    resolution: { choice: 'local' | 'incoming' } | { choice: 'merged'; annotation: Annotation },
  ): Promise<{ op: Op } & ApplyResult> {
    const conflict = await this.backend.transact([STORES.conflicts], 'readwrite', async (tx) => {
      const c = await tx.get<Conflict>(STORES.conflicts, conflictId);
      if (!c || c.resolved) throw new PersistError('unknown', `conflict not found: ${conflictId}`);
      await tx.put(STORES.conflicts, conflictId, { ...c, resolved: true });
      return c;
    });
    let chosen: Annotation;
    if (resolution.choice === 'merged') chosen = resolution.annotation;
    else if (resolution.choice === 'incoming') chosen = conflict.incoming;
    else chosen = conflict.local;
    // baseRev 取当前生效版本，保证这次写入能干净落库（若期间又被改，会再次冲突）。
    const current = await this.backend.transact([STORES.annotations], 'readonly', (tx) =>
      tx.get<Annotation>(STORES.annotations, conflict.annotationId),
    );
    return this.localMutate(
      conflict.projectId,
      tabId,
      'annotation.put',
      { ...chosen, deleted: false },
      current ? current.rev : null,
    );
  }

  // ---------- 播放位置 ----------

  savePlayback(state: PlaybackState): Promise<void> {
    return this.backend.transact([STORES.playback], 'readwrite', async (tx) => {
      await tx.put(STORES.playback, state.projectId, state);
    });
  }

  getPlayback(projectId: string): Promise<PlaybackState | null> {
    return this.backend.transact([STORES.playback], 'readonly', async (tx) => {
      return (await tx.get<PlaybackState>(STORES.playback, projectId)) ?? null;
    });
  }

  // ---------- 媒体二进制 ----------

  async getMediaBlob(projectId: string): Promise<Blob> {
    const blob = await this.backend.transact([STORES.media], 'readonly', (tx) =>
      tx.get<Blob>(STORES.media, projectId),
    );
    if (!blob) {
      throw new PersistError('media-missing', `媒体数据不存在（项目 ${projectId}）`);
    }
    return blob;
  }

  async replaceMediaBlob(projectId: string, media: Blob): Promise<void> {
    try {
      await this.backend.transact([STORES.media], 'readwrite', async (tx) => {
        await tx.put(STORES.media, projectId, media);
      });
    } catch (err) {
      throw wrapQuota(err);
    }
  }

  estimate(): Promise<StorageEstimate | null> {
    return this.estimateFn ? this.estimateFn() : Promise.resolve(null);
  }

  // ---------- 内部 ----------

  private async mustMeta(tx: LowTx, projectId: string): Promise<ProjectMeta> {
    const meta = await tx.get<ProjectMeta>(STORES.meta, projectId);
    if (!meta) throw new PersistError('unknown', `project meta missing: ${projectId}`);
    return meta;
  }

  private opsOfProject(tx: LowTx, projectId: string): Promise<Op[]> {
    return tx.getAllByProject<Op>(STORES.ops, projectId);
  }
}

export function opKey(projectId: string, seq: number): string {
  return `${projectId}:${seq.toString().padStart(12, '0')}`;
}

export function wrapQuota(err: unknown): Error {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'QuotaExceededError' || /quota/i.test((err as Error)?.message ?? '')) {
    return new PersistError('quota-exceeded', '本地存储空间不足，无法写入', err);
  }
  return err as Error;
}

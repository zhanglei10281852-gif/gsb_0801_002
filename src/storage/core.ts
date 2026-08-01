/**
 * 存储核心：在低层事务后端之上实现 WAL（操作日志）、崩溃恢复与并发冲突检测。
 * IndexedDB 与内存后端共用本实现，语义完全一致。
 */

import { randomToken, wallNow } from '../lib/ids';
import { cmpUs, wallClockNowUs } from '../lib/time';
import type {
  Annotation,
  Approval,
  Conflict,
  ImportRecord,
  Op,
  OpKind,
  PlaybackState,
  Project,
  ProjectMeta,
  ProjectSnapshot,
} from '../lib/types';
import { PersistError } from '../lib/types';
import type { ReviewPackage } from '../transfer/package';
import type {
  ApplyResult,
  CreateProjectInput,
  ImportLineage,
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
      const approvals = await tx.getAllByProject<Approval>(STORES.approvals, projectId);
      for (const a of approvals) await tx.del(STORES.approvals, a.id);
      const imports = await tx.getAll<ImportRecord>(STORES.imports);
      for (const r of imports) {
        if (r.projectId === projectId) await tx.del(STORES.imports, r.packageId);
      }
    });
  }

  async loadProject(projectId: string): Promise<ProjectSnapshot> {
    await this.recover(projectId);
    return this.backend.transact(ALL, 'readonly', async (tx) => {
      const project = await tx.get<Project>(STORES.projects, projectId);
      if (!project) throw new PersistError('unknown', `project not found: ${projectId}`);
      const anns = await tx.getAllByProject<Annotation>(STORES.annotations, projectId);
      const conflicts = await tx.getAllByProject<Conflict>(STORES.conflicts, projectId);
      const approvals = await tx.getAllByProject<Approval>(STORES.approvals, projectId);
      const playback = (await tx.get<PlaybackState>(STORES.playback, projectId)) ?? null;
      const ops = await this.opsOfProject(tx, projectId);
      const lastAppliedSeq = ops.reduce((m, o) => (o.state === 'applied' && o.seq > m ? o.seq : m), 0);
      return {
        project,
        annotations: anns.filter((a) => !a.deleted).sort((x, y) => cmpUs(x.startUs, y.startUs)),
        conflicts: conflicts.filter((c) => !c.resolved),
        approvals: approvals.sort((a, b) => cmpUs(a.createdAtUs, b.createdAtUs)),
        playback,
        lastAppliedSeq,
      };
    });
  }

  // ---------- 标识分配 ----------

  allocateAnnotationId(projectId: string): Promise<string> {
    return this.backend.transact([STORES.meta, STORES.projects], 'readwrite', async (tx) => {
      const meta = await this.mustMeta(tx, projectId);
      const n = meta.nextAnnotationSeq;
      meta.nextAnnotationSeq = n + 1;
      await tx.put(STORES.meta, projectId, meta);
      // 脱敏派生项目带盐：外部机器产生的 id 与内部永不冲突。
      const project = await tx.get<Project>(STORES.projects, projectId);
      const suffix = project?.externalSalt ?? randomToken(4);
      return `ann_${n.toString(36)}_${suffix}`;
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
    baseOpId: string | null = null,
  ): Promise<Op> {
    return this.backend.transact([STORES.meta, STORES.ops], 'readwrite', async (tx) => {
      const meta = await this.mustMeta(tx, projectId);
      const seq = meta.nextOpSeq;
      meta.nextOpSeq = seq + 1;
      await tx.put(STORES.meta, projectId, meta);
      const op: Op = {
        seq,
        opId: `${tabId}.${seq}`,
        projectId,
        tabId,
        kind,
        payload,
        baseRev,
        baseOpId,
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
      [STORES.ops, STORES.annotations, STORES.conflicts, STORES.projects, STORES.approvals],
      'readwrite',
      async (tx) => {
        let result: ApplyResult = { applied: true, conflict: null };
        if (op.kind === 'annotation.put') {
          result = await this.applyAnnotationPut(tx, op);
        } else if (op.kind === 'annotation.delete') {
          result = await this.applyAnnotationDelete(tx, op);
        } else if (op.kind === 'approval.create') {
          await this.applyApprovalCreate(tx, op);
        } else if (op.kind === 'approval.withdraw') {
          await this.applyApprovalWithdraw(tx, op);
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
      lastOpId: op.opId ?? incoming.lastOpId,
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
        lastOpId: op.opId ?? current.lastOpId,
        updatedAtUs: wallClockNowUs(),
      });
    }
    return { applied: true, conflict: null };
  }

  /** 审批创建：快照落库即冻结，之后无任何路径修改其内容。 */
  private async applyApprovalCreate(tx: LowTx, op: Op): Promise<void> {
    const approval = op.payload as Approval;
    const existing = await tx.get<Approval>(STORES.approvals, approval.id);
    if (existing) return; // 幂等（同一 op 重复送达）
    await tx.put(STORES.approvals, approval.id, { ...approval, status: 'active' });
  }

  /** 撤回审批：只追加状态元数据，冻结内容保持原样，操作本身留在 op 日志中可追溯。 */
  private async applyApprovalWithdraw(tx: LowTx, op: Op): Promise<void> {
    const { id } = op.payload as { id: string };
    const existing = await tx.get<Approval>(STORES.approvals, id);
    if (!existing || existing.status === 'withdrawn') return;
    await tx.put(STORES.approvals, id, {
      ...existing,
      status: 'withdrawn',
      withdrawnAtUs: op.createdAtUs,
      withdrawnBy: op.tabId,
    });
  }

  // ---------- 审批 ----------

  async createApproval(
    projectId: string,
    tabId: string,
    input: { label: string; approver: string; note: string },
  ): Promise<{ op: Op } & ApplyResult> {
    const draft = await this.backend.transact(
      [STORES.annotations, STORES.ops, STORES.meta],
      'readwrite',
      async (tx) => {
        const anns = (await tx.getAllByProject<Annotation>(STORES.annotations, projectId)).filter(
          (a) => !a.deleted,
        );
        const ops = await this.opsOfProject(tx, projectId);
        const applied = ops.filter((o) => o.state === 'applied').sort((a, b) => a.seq - b.seq);
        const head = applied[applied.length - 1] ?? null;
        const meta = await this.mustMeta(tx, projectId);
        const n = meta.nextApprovalSeq ?? 1;
        meta.nextApprovalSeq = n + 1;
        await tx.put(STORES.meta, projectId, meta);
        const approval: Approval = {
          id: `apr_${n.toString(36)}_${randomToken(4)}`,
          projectId,
          label: input.label,
          approver: input.approver,
          note: input.note,
          createdAtUs: wallClockNowUs(),
          headSeq: head?.seq ?? 0,
          headOpId: head?.opId ?? null,
          annotations: anns,
          status: 'active',
        };
        return approval;
      },
    );
    return this.localMutate(projectId, tabId, 'approval.create', draft, null);
  }

  withdrawApproval(
    projectId: string,
    tabId: string,
    approvalId: string,
  ): Promise<{ op: Op } & ApplyResult> {
    return this.localMutate(projectId, tabId, 'approval.withdraw', { id: approvalId }, null);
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
    // 记录因果基线（baseOpId），供跨机器导入时做冲突检测。
    let baseOpId: string | null = null;
    if (kind === 'annotation.put' || kind === 'annotation.delete') {
      const id =
        kind === 'annotation.put'
          ? (payload as Annotation).id
          : (payload as { id: string }).id;
      const current = await this.backend.transact([STORES.annotations], 'readonly', (tx) =>
        tx.get<Annotation>(STORES.annotations, id),
      );
      baseOpId = current?.lastOpId ?? null;
    }
    const op = await this.appendOp(projectId, tabId, kind, payload, baseRev, baseOpId);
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

  // ---------- 审阅包（离线交接） ----------

  private static readonly MACHINE_KEY = '__machine__';

  getMachineId(): Promise<string> {
    return this.backend.transact([STORES.meta], 'readwrite', async (tx) => {
      const existing = await tx.get<{ value: string }>(STORES.meta, StorageCore.MACHINE_KEY);
      if (existing) return existing.value;
      const value = `m-${randomToken(8)}`;
      await tx.put(STORES.meta, StorageCore.MACHINE_KEY, { value });
      return value;
    });
  }

  async exportProjectData(projectId: string): Promise<{
    project: Project;
    ops: Op[];
    machineId: string;
    mediaBlob: Blob | null;
  }> {
    await this.recover(projectId);
    const machineId = await this.getMachineId();
    return this.backend.transact(
      [STORES.projects, STORES.ops, STORES.media],
      'readonly',
      async (tx) => {
        const project = await tx.get<Project>(STORES.projects, projectId);
        if (!project) throw new PersistError('unknown', `project not found: ${projectId}`);
        const ops = (await this.opsOfProject(tx, projectId))
          .filter((o) => o.state === 'applied')
          .sort((a, b) => a.seq - b.seq);
        const mediaBlob = (await tx.get<Blob>(STORES.media, projectId)) ?? null;
        return { project, ops, machineId, mediaBlob };
      },
    );
  }

  /**
   * 脱敏派生所需的持久化数据：指定审批快照 + 冻结点之前的完整 op 历史。
   * 脱敏处理在 transfer 层完成，本方法只做读取。
   */
  async exportApprovalData(approvalId: string): Promise<{
    project: Project;
    approval: Approval;
    ops: Op[];
  }> {
    return this.backend.transact(
      [STORES.projects, STORES.ops, STORES.approvals],
      'readonly',
      async (tx) => {
        const approval = await tx.get<Approval>(STORES.approvals, approvalId);
        if (!approval) throw new PersistError('unknown', `approval not found: ${approvalId}`);
        const project = await tx.get<Project>(STORES.projects, approval.projectId);
        if (!project) throw new PersistError('unknown', `project not found: ${approval.projectId}`);
        const ops = (await this.opsOfProject(tx, approval.projectId))
          .filter((o) => o.state === 'applied' && o.seq <= approval.headSeq)
          .sort((a, b) => a.seq - b.seq);
        return { project, approval, ops };
      },
    );
  }

  prepareImport(pkg: ReviewPackage): Promise<ImportRecord> {
    return this.backend.transact(
      [STORES.projects, STORES.meta, STORES.imports],
      'readwrite',
      async (tx) => {
        // 幂等：同一包再次导入 → 沿用既有游标继续（或已完成则由 opId 去重兜底）。
        const existing = await tx.get<ImportRecord>(STORES.imports, pkg.packageId);
        if (existing) return existing;
        let createdProject = false;
        const project = await tx.get<Project>(STORES.projects, pkg.project.id);
        if (!project) {
          createdProject = true;
          await tx.put(STORES.projects, pkg.project.id, {
            ...pkg.project,
            mediaSha256: pkg.media.sha256 ?? undefined,
            originMachineId: pkg.origin.machineId,
          });
          const meta: ProjectMeta = {
            projectId: pkg.project.id,
            nextOpSeq: 1,
            // 批注 id 的全局唯一性依赖「计数器 + 随机位」；导入的项目从历史 id 推导计数器起点。
            nextAnnotationSeq: maxAnnotationSeq(pkg.ops) + 1,
          };
          await tx.put(STORES.meta, pkg.project.id, meta);
        }
        const record: ImportRecord = {
          packageId: pkg.packageId,
          projectId: pkg.project.id,
          projectName: pkg.project.name,
          originMachineId: pkg.origin.machineId,
          exportedAtUs: pkg.exportedAtUs,
          totalOps: pkg.ops.length,
          nextIndex: 0,
          conflicts: 0,
          createdProject,
          status: 'in-progress',
          updatedAtUs: wallClockNowUs(),
        };
        await tx.put(STORES.imports, pkg.packageId, record);
        return record;
      },
    );
  }

  applyImportChunk(packageId: string, ops: Op[], nextIndex: number): Promise<Conflict[]> {
    return this.backend.transact(
      [STORES.meta, STORES.ops, STORES.annotations, STORES.conflicts, STORES.imports, STORES.approvals],
      'readwrite',
      async (tx) => {
        const record = await tx.get<ImportRecord>(STORES.imports, packageId);
        if (!record) throw new PersistError('unknown', `import record missing: ${packageId}`);
        const projectId = record.projectId;
        const meta = await this.mustMeta(tx, projectId);
        const existing = await this.opsOfProject(tx, projectId);
        const seen = new Set(existing.map((o) => o.opId).filter(Boolean));
        const conflicts: Conflict[] = [];

        for (const src of ops) {
          if (src.opId && seen.has(src.opId)) continue; // 幂等去重
          const seq = meta.nextOpSeq;
          meta.nextOpSeq = seq + 1;
          const op: Op = { ...src, seq, state: 'applied' };
          if (op.kind === 'annotation.put') {
            const conflict = await this.applyImportedPut(tx, op);
            if (conflict) conflicts.push(conflict);
          } else if (op.kind === 'annotation.delete') {
            const conflict = await this.applyImportedDelete(tx, op);
            if (conflict) conflicts.push(conflict);
          } else if (op.kind === 'approval.create') {
            await this.applyApprovalCreate(tx, op);
          } else if (op.kind === 'approval.withdraw') {
            await this.applyApprovalWithdraw(tx, op);
          } else if (op.kind === 'project.update') {
            const patch = op.payload as Partial<Project> & { id: string };
            const current = await tx.get<Project>(STORES.projects, projectId);
            if (current && patch.name) {
              await tx.put(STORES.projects, projectId, { ...current, name: patch.name });
            }
          }
          await tx.put(STORES.ops, opKey(projectId, seq), op);
          if (op.opId) seen.add(op.opId);
        }

        await tx.put(STORES.meta, projectId, meta);
        await tx.put(STORES.imports, packageId, {
          ...record,
          nextIndex,
          conflicts: record.conflicts + conflicts.length,
          updatedAtUs: wallClockNowUs(),
        });
        return conflicts;
      },
    );
  }

  /** 因果规则：当前版本正是写入方基线 → 干净应用；否则生成冲突，双方版本都保留。 */
  private async applyImportedPut(tx: LowTx, op: Op): Promise<Conflict | null> {
    const incoming = op.payload as Annotation;
    const current = await tx.get<Annotation>(STORES.annotations, incoming.id);
    if (current?.lastOpId && current.lastOpId === op.opId) return null; // 已应用过
    const baseMatches =
      !current || current.lastOpId === undefined
      ? !current // 本机遗留数据（无 lastOpId）一律走冲突，交人工判断
      : current.lastOpId === (op.baseOpId ?? null);
    if (baseMatches) {
      await tx.put(STORES.annotations, incoming.id, {
        ...incoming,
        rev: op.seq,
        lastOpId: op.opId,
        updatedAtUs: wallClockNowUs(),
      });
      return null;
    }
    return this.recordConflict(tx, op, current ?? null, incoming);
  }

  private async applyImportedDelete(tx: LowTx, op: Op): Promise<Conflict | null> {
    const { id } = op.payload as { id: string };
    const current = await tx.get<Annotation>(STORES.annotations, id);
    if (!current) return null; // 本地从未有过，无需删除
    if (current.lastOpId && current.lastOpId === op.opId) return null;
    const baseMatches =
      current.lastOpId === undefined ? false : current.lastOpId === (op.baseOpId ?? null);
    if (baseMatches) {
      await tx.put(STORES.annotations, id, {
        ...current,
        deleted: true,
        rev: op.seq,
        lastOpId: op.opId,
        updatedAtUs: wallClockNowUs(),
      });
      return null;
    }
    const tombstone: Annotation = { ...current, deleted: true };
    return this.recordConflict(tx, op, current, tombstone);
  }

  finishImport(packageId: string): Promise<void> {
    return this.backend.transact([STORES.imports], 'readwrite', async (tx) => {
      await tx.del(STORES.imports, packageId);
    });
  }

  getImportRecord(packageId: string): Promise<ImportRecord | null> {
    return this.backend.transact([STORES.imports], 'readonly', async (tx) => {
      return (await tx.get<ImportRecord>(STORES.imports, packageId)) ?? null;
    });
  }

  /**
   * 包谱系分析：沿 opId 找共同祖先，判断包带来的是不是一个「基于旧版本的分支」。
   * 只读，不写任何数据。
   */
  analyzeImport(pkg: ReviewPackage): Promise<ImportLineage> {
    return this.backend.transact([STORES.ops, STORES.projects], 'readonly', async (tx) => {
      const project = await tx.get<Project>(STORES.projects, pkg.project.id);
      const localOps = project ? await this.opsOfProject(tx, pkg.project.id) : [];
      const localOpIds = new Set(localOps.map((o) => o.opId).filter(Boolean));
      const pkgOpIds = new Set(pkg.ops.map((o) => o.opId));

      let ancestorIndex = -1;
      for (let i = pkg.ops.length - 1; i >= 0; i--) {
        if (pkg.ops[i].opId && localOpIds.has(pkg.ops[i].opId)) {
          ancestorIndex = i;
          break;
        }
      }
      const incomingCount = pkg.ops
        .slice(ancestorIndex + 1)
        .filter((o) => o.opId && !localOpIds.has(o.opId)).length;
      const localOnlyCount = localOps.filter((o) => o.opId && !pkgOpIds.has(o.opId)).length;
      return {
        hasProject: Boolean(project),
        ancestorOpId: ancestorIndex >= 0 ? (pkg.ops[ancestorIndex].opId ?? null) : null,
        ancestorIndex,
        incomingCount,
        localOnlyCount,
      };
    });
  }

  listActiveImports(): Promise<ImportRecord[]> {
    return this.backend.transact([STORES.imports], 'readonly', async (tx) => {
      return tx.getAll<ImportRecord>(STORES.imports);
    });
  }

  async cancelImport(packageId: string): Promise<void> {
    const record = await this.getImportRecord(packageId);
    if (!record) return;
    if (record.createdProject) {
      // 项目由本次导入创建：整体删除（含游标），不留半成品。
      await this.deleteProject(record.projectId);
    } else {
      await this.finishImport(packageId);
    }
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

/** 从包内 op 快照中推导批注计数器起点，保证导入后新分配 id 绝不与历史冲突。 */
export function maxAnnotationSeq(ops: Op[]): number {
  let max = 0;
  for (const op of ops) {
    if (op.kind !== 'annotation.put') continue;
    const m = /^ann_([0-9a-z]+)_/.exec((op.payload as Annotation).id);
    if (m) max = Math.max(max, parseInt(m[1], 36));
  }
  return max;
}

export function wrapQuota(err: unknown): Error {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'QuotaExceededError' || /quota/i.test((err as Error)?.message ?? '')) {
    return new PersistError('quota-exceeded', '本地存储空间不足，无法写入', err);
  }
  return err as Error;
}

import { defineStore } from 'pinia';
import { ref, computed, shallowRef } from 'vue';
import { ProjectSession, type SessionState } from '../core/session';
import type { Conflict } from '../core/reducer';
import type { Project, Annotation, AnnotationStatus } from '../core/model';
import type { AnnotationPatch } from '../core/oplog';
import type { Micros } from '../core/micros';
import { fromSeconds } from '../core/micros';
import {
  createDefaultAdapter,
  StorageError,
  type StorageAdapter,
  type ProjectSummary,
} from '../storage';
import { newId } from '../core/ids';
import { BroadcastChannelBus } from '../core/channel';
import { fingerprintBlob } from '../core/hash';
import {
  buildPackage,
  parseAndVerify,
  serializePackage,
  type MediaFingerprint,
  type PackageProvenance,
  type PackageLineage,
  type ReviewPackage,
} from '../core/reviewPackage';
import { PackageImporter, type ImportProgress, type ImportResult } from '../core/importer';
import { diffAnnotations, type VersionDiff } from '../core/diff';
import { deriveRedactedPackageContent, REDACTED_TEAM } from '../core/redaction';
import type { ApprovalSnapshot } from '../core/model';

/**
 * UI-facing store.
 * -----------------------------------------------------------------------------
 * This is the ONLY bridge between Vue components and the persistence core. It
 * owns a StorageAdapter and a ProjectSession; components call intent methods
 * here and read reactive state. Components never import the storage layer or
 * touch IndexedDB — that boundary is enforced by keeping all adapter usage in
 * this module (and the session it drives).
 *
 * `phase` drives the required lifecycle UI states:
 *   loading      – first paint / restoring from disk
 *   processing   – a durable write or media decode is in flight
 *   ready        – a project is open and idle
 *   empty        – no project selected yet (project list)
 *   storage-full – last write hit the quota; user must free space
 *   media-error  – stored media is missing/changed and cannot be played
 */
export type Phase =
  | 'loading'
  | 'processing'
  | 'ready'
  | 'empty'
  | 'storage-full'
  | 'media-error';

const ORIGIN_KEY = 'mrs.origin';
const AUTHOR_KEY = 'mrs.author';

/** A per-window stable id, persisted so reloads of the SAME tab keep identity. */
function resolveOrigin(): string {
  try {
    const existing = sessionStorage.getItem(ORIGIN_KEY);
    if (existing) return existing;
    const id = `win-${newId().slice(0, 8)}`;
    sessionStorage.setItem(ORIGIN_KEY, id);
    return id;
  } catch {
    return `win-${newId().slice(0, 8)}`;
  }
}

export const useStore = defineStore('review', () => {
  const phase = ref<Phase>('loading');
  const durable = ref(true);
  const errorMessage = ref<string | null>(null);
  const projects = ref<ProjectSummary[]>([]);
  const project = ref<Project | null>(null);
  const conflicts = ref<Conflict[]>([]);
  const statusFilter = ref<Set<AnnotationStatus>>(new Set());
  const activeAnnotationId = ref<string | null>(null);

  // --- Package handoff state ---
  /** Live progress of an in-flight import (null when none). */
  const importProgress = ref<ImportProgress | null>(null);
  /** Verified package awaiting the user's confirmation to import. */
  const pendingPackage = ref<ReviewPackage | null>(null);
  /** Human-readable verification message when a package fails to load. */
  const packageError = ref<string | null>(null);
  /** True while a package is being exported/serialized. */
  const exporting = ref(false);
  /** Summary of the last completed import merge (classification + approved diff). */
  const lastMergeResult = ref<ImportResult | null>(null);

  // --- Approval + comparison state ---
  /** The snapshot currently selected for version comparison (id). */
  const compareSnapshotId = ref<string | null>(null);

  // Non-reactive infrastructure kept in shallowRefs to avoid deep proxying.
  const adapter = shallowRef<StorageAdapter | null>(null);
  const session = shallowRef<ProjectSession | null>(null);
  const importer = shallowRef<PackageImporter | null>(null);
  const bus = shallowRef<BroadcastChannelBus | null>(null);
  // The live object URL for the currently loaded media blob (revoked on swap).
  const mediaUrl = ref<string | null>(null);

  const origin = resolveOrigin();
  const author = ref<string>(loadAuthor());

  function loadAuthor(): string {
    try {
      return localStorage.getItem(AUTHOR_KEY) ?? 'Reviewer';
    } catch {
      return 'Reviewer';
    }
  }

  function setAuthor(name: string): void {
    author.value = name.trim() || 'Reviewer';
    try {
      localStorage.setItem(AUTHOR_KEY, author.value);
    } catch {
      /* ignore */
    }
  }

  const visibleAnnotations = computed<Annotation[]>(() => {
    if (!project.value) return [];
    const all = Object.values(project.value.annotations).filter((a) => !a.deleted);
    const filtered =
      statusFilter.value.size === 0
        ? all
        : all.filter((a) => statusFilter.value.has(a.status));
    return filtered.sort((a, b) => (BigInt(a.start) < BigInt(b.start) ? -1 : 1));
  });

  /** Approval snapshots on the project (newest last), for the timeline UI. */
  const approvals = computed<ApprovalSnapshot[]>(() => project.value?.approvals ?? []);

  /** The latest non-withdrawn approval, or null. */
  const activeApproval = computed<ApprovalSnapshot | null>(() => {
    const list = project.value?.approvals ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (!list[i].withdrawn) return list[i];
    }
    return null;
  });

  /**
   * Diff of the current live annotations against the snapshot selected for
   * comparison (or the active approval when none is explicitly selected). All
   * positions are canonical integer micros — the diff engine compares bigints.
   */
  const comparisonDiff = computed<{ snapshot: ApprovalSnapshot; diff: VersionDiff } | null>(
    () => {
      if (!project.value) return null;
      const id = compareSnapshotId.value ?? activeApproval.value?.id ?? null;
      if (!id) return null;
      const snap = project.value.approvals.find((a) => a.id === id);
      if (!snap) return null;
      return { snapshot: snap, diff: diffAnnotations(snap.annotations, project.value.annotations) };
    },
  );

  function applySessionState(s: SessionState): void {
    project.value = s.project;
    conflicts.value = s.conflicts;
  }

  async function init(): Promise<void> {
    phase.value = 'loading';
    try {
      const created = createDefaultAdapter();
      adapter.value = created.adapter;
      durable.value = created.durable;
      await created.adapter.init();
      bus.value = new BroadcastChannelBus();
      await refreshProjectList();
      phase.value = 'empty';
    } catch (err) {
      handleError(err);
    }
  }

  async function refreshProjectList(): Promise<void> {
    if (!adapter.value) return;
    projects.value = await adapter.value.listProjects();
  }

  async function createProject(name: string): Promise<void> {
    if (!adapter.value || !bus.value) return;
    phase.value = 'processing';
    try {
      const id = `proj-${newId()}`;
      const s = new ProjectSession(id, origin, author.value, adapter.value, bus.value);
      await s.load();
      await s.createProject(name || 'Untitled review');
      bindSession(s);
      await refreshProjectList();
      phase.value = 'ready';
    } catch (err) {
      handleError(err);
    }
  }

  async function openProject(id: string): Promise<void> {
    if (!adapter.value || !bus.value) return;
    phase.value = 'processing';
    try {
      session.value?.close();
      const s = new ProjectSession(id, origin, author.value, adapter.value, bus.value);
      await s.load();
      bindSession(s);
      await loadMediaBlob();
      phase.value = project.value ? 'ready' : 'empty';
    } catch (err) {
      handleError(err);
    }
  }

  function bindSession(s: ProjectSession): void {
    session.value = s;
    s.subscribe(applySessionState);
  }

  function closeProject(): void {
    session.value?.close();
    session.value = null;
    project.value = null;
    conflicts.value = [];
    activeAnnotationId.value = null;
    revokeMediaUrl();
    phase.value = 'empty';
  }

  // --- Media -----------------------------------------------------------------

  async function attachLocalFile(file: File): Promise<void> {
    if (!session.value || !adapter.value) return;
    phase.value = 'processing';
    try {
      const kind: 'video' | 'audio' = file.type.startsWith('audio')
        ? 'audio'
        : 'video';
      const mediaId = await session.value.attachMedia({
        name: file.name,
        mime: file.type || 'application/octet-stream',
        size: file.size,
        lastModified: file.lastModified,
        kind,
      });
      // Persist the bytes LOCALLY only — never uploaded anywhere.
      await adapter.value.putMediaBlob({
        projectId: session.value.projectId,
        mediaId,
        name: file.name,
        mime: file.type,
        size: file.size,
        lastModified: file.lastModified,
        blob: file,
      });
      await loadMediaBlob();
      phase.value = 'ready';
    } catch (err) {
      handleError(err);
    }
  }

  async function loadMediaBlob(): Promise<void> {
    revokeMediaUrl();
    const media = project.value?.media;
    if (!session.value || !adapter.value || !media) return;
    const record = await adapter.value.getMediaBlob(session.value.projectId, media.id);
    if (!record) {
      // Bytes are gone (evicted / different machine): surface media-error but
      // keep the project + annotations intact so review notes are not lost.
      phase.value = 'media-error';
      return;
    }
    // Heuristic: if size/lastModified differ from what was recorded, the user
    // likely picked a different file — flag it rather than trust timestamps.
    if (record.size !== media.size || record.lastModified !== media.lastModified) {
      phase.value = 'media-error';
      return;
    }
    mediaUrl.value = URL.createObjectURL(record.blob);
  }

  function revokeMediaUrl(): void {
    if (mediaUrl.value) {
      URL.revokeObjectURL(mediaUrl.value);
      mediaUrl.value = null;
    }
  }

  async function setMediaDuration(durationMicros: Micros): Promise<void> {
    const media = project.value?.media;
    if (!session.value || !media || media.durationMicros) return;
    try {
      await session.value.setMediaDuration(media.id, durationMicros);
    } catch (err) {
      handleError(err);
    }
  }

  // --- Playhead --------------------------------------------------------------

  let playheadTimer: ReturnType<typeof setTimeout> | null = null;
  /** Debounced persistence of the playhead (fires while scrubbing/playing). */
  function persistPlayhead(seconds: number): void {
    if (!session.value) return;
    if (playheadTimer) clearTimeout(playheadTimer);
    playheadTimer = setTimeout(() => {
      session.value?.setPlayhead(fromSeconds(seconds)).catch(handleError);
    }, 400);
  }

  // --- Annotations -----------------------------------------------------------

  async function createAnnotation(input: {
    start: Micros;
    end: Micros;
    status: AnnotationStatus;
    tags: string[];
    body: string;
  }): Promise<void> {
    if (!session.value) return;
    try {
      const id = await session.value.createAnnotation(input);
      activeAnnotationId.value = id;
    } catch (err) {
      handleError(err);
    }
  }

  async function updateAnnotation(id: string, patch: AnnotationPatch): Promise<void> {
    if (!session.value) return;
    try {
      await session.value.updateAnnotation(id, patch);
    } catch (err) {
      handleError(err);
    }
  }

  async function deleteAnnotation(id: string): Promise<void> {
    if (!session.value) return;
    try {
      await session.value.deleteAnnotation(id);
    } catch (err) {
      handleError(err);
    }
  }

  async function resolveConflict(
    conflict: Conflict,
    resolution: 'keep-current' | 'apply',
    patch?: AnnotationPatch,
  ): Promise<void> {
    if (!session.value) return;
    try {
      await session.value.resolveConflict(conflict, resolution, patch);
    } catch (err) {
      handleError(err);
    }
  }

  // --- Approvals + version comparison ---------------------------------------

  /** Freeze the current state as an immutable approval snapshot. */
  async function approve(label: string, note: string): Promise<void> {
    if (!session.value) return;
    try {
      await session.value.approve(label || `审批 ${new Date().toLocaleString()}`, note);
    } catch (err) {
      handleError(err);
    }
  }

  /** Withdraw an approval (content stays frozen for the audit trail). */
  async function withdrawApproval(approvalId: string, note: string): Promise<void> {
    if (!session.value) return;
    try {
      await session.value.withdrawApproval(approvalId, note);
    } catch (err) {
      handleError(err);
    }
  }

  /** Select which approval snapshot the comparison view diffs against. */
  function setCompareSnapshot(id: string | null): void {
    compareSnapshotId.value = id;
  }

  function toggleStatusFilter(status: AnnotationStatus): void {
    const next = new Set(statusFilter.value);
    if (next.has(status)) next.delete(status);
    else next.add(status);
    statusFilter.value = next;
  }

  function clearStatusFilter(): void {
    statusFilter.value = new Set();
  }

  function setActive(id: string | null): void {
    activeAnnotationId.value = id;
  }

  async function deleteProject(id: string): Promise<void> {
    if (!adapter.value) return;
    try {
      if (session.value?.projectId === id) closeProject();
      await adapter.value.deleteProject(id);
      await refreshProjectList();
    } catch (err) {
      handleError(err);
    }
  }

  // --- Package handoff (export / import) -------------------------------------

  /**
   * Build a review package for the OPEN project and trigger a local download.
   * The package carries metadata + media fingerprint + the full op log, but
   * NOT the media bytes. It is checksummed so the receiver can verify it.
   */
  async function exportPackage(): Promise<void> {
    if (!session.value || !adapter.value || !project.value) return;
    exporting.value = true;
    try {
      const proj = project.value;
      let media: MediaFingerprint | null = null;
      if (proj.media) {
        // Fingerprint the local bytes if we still have them, so the receiver
        // can confirm they re-attached the same source file.
        const rec = await adapter.value.getMediaBlob(proj.id, proj.media.id);
        let contentHash: string | null = null;
        if (rec) {
          contentHash = (await fingerprintBlob(rec.blob)).hash;
        }
        media = {
          mediaId: proj.media.id,
          name: proj.media.name,
          mime: proj.media.mime,
          size: proj.media.size,
          kind: proj.media.kind,
          contentHash,
          durationMicros: proj.media.durationMicros,
        };
      }
      const provenance: PackageProvenance = {
        exportedBy: author.value,
        exportedByOrigin: origin,
        exportedAt: Date.now(),
        tool: 'Local Media Review Station',
      };
      // Mint a fresh package id and record it in the genealogy. Parents are the
      // package ids we already knew (prior exports/merges), so a receiver can
      // find the common ancestor of a branch built from this or an older export.
      const packageId = `pkg-${newId()}`;
      const parents = proj.lineage.map((l) => l.packageId);
      const approvedIds = proj.approvals.filter((a) => !a.withdrawn).map((a) => a.id);
      // Persist our own lineage marker BEFORE building, so the exported log
      // carries it and future merges see this package as an ancestor.
      await session.value.markLineage(
        packageId,
        parents,
        session.value.getOps().map((o) => o.opId),
        'export',
      );
      const lineage: PackageLineage = { packageId, parents, approvedIds };
      const pkg = buildPackage({
        project: { id: proj.id, name: proj.name, createdAt: proj.createdAt },
        media,
        ops: session.value.getOps(),
        provenance,
        lineage,
      });
      downloadPackage(pkg, proj.name);
    } catch (err) {
      handleError(err);
    } finally {
      exporting.value = false;
    }
  }

  /** Serialize a package to a .mrvpkg.json blob and trigger a local download. */
  function downloadPackage(pkg: ReviewPackage, projectName: string, suffix = ''): void {
    const blob = new Blob([serializePackage(pkg)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeName = projectName.replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40);
    a.href = url;
    a.download = `${safeName || 'review'}${suffix}.mrvpkg.json`;
    a.click();
    // Give the browser a tick to start the download before revoking.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /**
   * Export a REDACTED review package derived from an approval snapshot, for
   * external collaboration. It carries NO raw media and NO internal author
   * names: the op log is reconstructed from the frozen snapshot with authors
   * aliased and media identity stripped (duration kept so the timeline aligns).
   * Stable annotation ids and integer-micros bounds are preserved, and a fresh
   * lineage packageId is minted + recorded on the origin project so external
   * feedback built on this package reconnects to the genealogy as a branch. The
   * approved snapshot itself is only READ — never modified.
   */
  async function exportRedactedPackage(approvalId: string): Promise<void> {
    if (!session.value || !project.value) return;
    exporting.value = true;
    try {
      const proj = project.value;
      const approval = proj.approvals.find((a) => a.id === approvalId);
      if (!approval) {
        errorMessage.value = '找不到指定的审批快照，无法导出脱敏包。';
        return;
      }
      // Frontier: synthetic redacted ops sit ABOVE everything the origin log has,
      // so on round-trip they are safe no-ops (ids already exist) and can never
      // rewrite approved content.
      const ops = session.value.getOps();
      const baseSeq = ops.reduce((m, o) => Math.max(m, o.seq), 0);
      const { ops: redactedOps, media, redaction } = deriveRedactedPackageContent(
        approval,
        proj.id,
        proj.name,
        baseSeq,
      );

      // Mint a lineage id for the redacted package and record it as an EXPORT on
      // the origin project. Parents = the package ids we already know, so the
      // returning external feedback finds a common ancestor here and merges as a
      // branch instead of overwriting.
      const packageId = `pkg-redacted-${newId()}`;
      const parents = proj.lineage.map((l) => l.packageId);
      await session.value.markLineage(
        packageId,
        parents,
        redactedOps.map((o) => o.opId),
        'export',
      );

      const provenance: PackageProvenance = {
        // Deliberately NOT the real author — external parties must not see it.
        exportedBy: REDACTED_TEAM,
        exportedByOrigin: 'redacted',
        exportedAt: Date.now(),
        tool: 'Local Media Review Station (redacted export)',
      };
      const lineage: PackageLineage = { packageId, parents, approvedIds: [approval.id] };
      const pkg = buildPackage({
        project: { id: proj.id, name: proj.name, createdAt: proj.createdAt },
        media,
        ops: redactedOps,
        provenance,
        lineage,
        redaction,
      });
      downloadPackage(pkg, proj.name, '.redacted');
    } catch (err) {
      handleError(err);
    } finally {
      exporting.value = false;
    }
  }

  /**
   * Read + verify a package file WITHOUT applying it. On success the package is
   * staged in `pendingPackage` and the UI shows its provenance so the user can
   * confirm the import. Corrupt / unsupported packages are rejected up front.
   */
  async function loadPackageFile(file: File): Promise<void> {
    packageError.value = null;
    pendingPackage.value = null;
    try {
      const text = await file.text();
      const { pkg, verification } = parseAndVerify(text);
      if (!pkg) {
        packageError.value = verification.message ?? '包校验失败';
        return;
      }
      pendingPackage.value = pkg;
    } catch (err) {
      packageError.value = err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * Apply the staged package. If a local project with the same id exists we
   * merge into it (resumable, idempotent); otherwise we create a fresh project
   * shell and merge. Returns nothing; progress + conflicts flow through refs.
   */
  async function confirmImport(): Promise<void> {
    const pkg = pendingPackage.value;
    if (!pkg || !adapter.value || !bus.value) return;
    phase.value = 'processing';
    try {
      // Merge into the same project id the package names, so re-importing an
      // updated package from the other crew converges instead of forking.
      const targetId = pkg.project.id;
      importer.value = new PackageImporter(
        pkg,
        targetId,
        adapter.value,
        (p) => {
          importProgress.value = p;
        },
        undefined,
        { origin, author: author.value },
      );
      const result = await importer.value.run();
      lastMergeResult.value = result;
      await refreshProjectList();
      pendingPackage.value = null;

      if (result.status === 'complete' || result.status === 'paused') {
        // Open the merged project so the user sees results + any conflicts. The
        // import merges as a BRANCH (append + dedup) and never overwrites the
        // current project; branch classification + approved diff are in result.
        await openProject(targetId);
        if (result.status === 'paused') {
          errorMessage.value = '导入已暂停，可稍后继续。';
        }
      } else if (result.status === 'error') {
        errorMessage.value = `导入中断：${result.message ?? '未知错误'}（可稍后继续，已提交部分不会丢失）`;
        phase.value = project.value ? 'ready' : 'empty';
      }
    } catch (err) {
      handleError(err);
    }
  }

  /** Pause a running import after the current chunk commits durably. */
  function pauseImport(): void {
    importer.value?.pause();
  }

  /** Resume a paused/interrupted import from its durable ledger cursor. */
  async function resumeImport(): Promise<void> {
    if (!importer.value) return;
    phase.value = 'processing';
    try {
      const result = await importer.value.run();
      await refreshProjectList();
      if (result.status === 'complete') {
        await openProject(importer.value.getProgress().targetProjectId);
      } else if (result.status === 'error') {
        errorMessage.value = `导入中断：${result.message ?? '未知错误'}`;
        phase.value = project.value ? 'ready' : 'empty';
      }
    } catch (err) {
      handleError(err);
    }
  }

  /** Dismiss the staged package / import banners. */
  function dismissImport(): void {
    pendingPackage.value = null;
    packageError.value = null;
    importProgress.value = null;
    importer.value = null;
  }

  function handleError(err: unknown): void {
    if (err instanceof StorageError) {
      if (err.code === 'quota-exceeded') {
        phase.value = 'storage-full';
        errorMessage.value = '本地存储空间不足，请清理浏览器存储后重试。';
        return;
      }
      if (err.code === 'unavailable') {
        errorMessage.value = '当前浏览器不支持本地存储，数据将无法持久化。';
        phase.value = 'ready';
        return;
      }
    }
    errorMessage.value = err instanceof Error ? err.message : String(err);
    // Keep the app usable; do not hard-crash the phase.
    if (phase.value === 'processing') phase.value = project.value ? 'ready' : 'empty';
  }

  function dismissError(): void {
    errorMessage.value = null;
  }

  return {
    // state
    phase,
    durable,
    errorMessage,
    projects,
    project,
    conflicts,
    statusFilter,
    activeAnnotationId,
    mediaUrl,
    author,
    origin,
    importProgress,
    pendingPackage,
    packageError,
    exporting,
    lastMergeResult,
    compareSnapshotId,
    // getters
    visibleAnnotations,
    approvals,
    activeApproval,
    comparisonDiff,
    // actions
    init,
    setAuthor,
    refreshProjectList,
    createProject,
    openProject,
    closeProject,
    deleteProject,
    attachLocalFile,
    setMediaDuration,
    persistPlayhead,
    createAnnotation,
    updateAnnotation,
    deleteAnnotation,
    resolveConflict,
    approve,
    withdrawApproval,
    setCompareSnapshot,
    toggleStatusFilter,
    clearStatusFilter,
    setActive,
    dismissError,
    exportPackage,
    exportRedactedPackage,
    loadPackageFile,
    confirmImport,
    pauseImport,
    resumeImport,
    dismissImport,
  };
});

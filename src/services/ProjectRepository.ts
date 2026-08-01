import type { Annotation, AnnotationStatus } from "../model/annotations";
import { normalizeTags, validateInterval } from "../model/annotations";
import { createStableId } from "../model/ids";
import type {
  ApprovalSnapshot,
  CreateProjectOperation,
  Operation,
  OperationPayload,
  ProjectInfo,
} from "../model/operations";
import type {
  MediaFingerprint,
  RedactedPackageSource,
  ReviewPackage,
} from "../model/reviewPackage";
import type { MicrosecondString } from "../model/time";
import { asMicrosecondString } from "../model/time";
import {
  compareWithApprovedSnapshot,
  findCommonAncestorOperations,
  getCurrentAnnotations,
  reduceOperations,
  type ReducedProjectState,
  type VersionComparison,
} from "../state/projectReducer";
import { normalizeStorageError } from "./errors";
import { buildReviewPackage, computeHeadIds } from "./reviewPackageService";
import {
  assertRedactedPackageSafety,
  buildRedactedReviewPackage,
  getPackageKind,
  inferTimelineDuration,
  markRedactedFeedbackPackage,
} from "./externalPackageService";
import {
  ImportControllerImpl,
  prepareImport,
  type ImportController,
} from "./importController";
import type { StorageAdapter } from "./storage/StorageAdapter";

export interface NewProjectInput {
  name: string;
  file: File;
  handle?: FileSystemFileHandle;
}

export interface AnnotationInput {
  start: MicrosecondString;
  end: MicrosecondString;
  author: string;
  status: AnnotationStatus;
  tags: string[];
  body: string;
}

export class ProjectRepository {
  readonly clientId: string;
  private clientLabel: string;
  private operations: Operation[] = [];
  private state: ReducedProjectState = reduceOperations([]);
  private lamport = 0;
  private commitQueue = Promise.resolve();
  private unsubscribe: (() => void) | null = null;
  private currentProjectId: string | null = null;
  private listeners = new Set<() => void>();
  private revision = 0;

  constructor(
    private readonly storage: StorageAdapter,
    clientId: string,
    clientLabel: string,
  ) {
    this.clientId = clientId;
    this.clientLabel = clientLabel;
  }

  get current(): ReducedProjectState {
    return this.state;
  }

  get allOperations(): Operation[] {
    return [...this.operations];
  }

  getRevision(): number {
    return this.revision;
  }

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.storage.subscribe((event) => {
      if (
        event.type === "operation" &&
        event.operation &&
        event.projectId === this.currentProjectId &&
        event.operation.clientId !== this.clientId
      ) {
        void this.reloadCurrentProject().then(() => this.notify());
      }
    });
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  async listProjects() {
    return this.storage.listProjects();
  }

  async createProject(input: NewProjectInput): Promise<string> {
    const now = new Date().toISOString();
    const projectId = createStableId("project");
    const operationId = createStableId("operation");
    const project: ProjectInfo = {
      id: projectId,
      name: input.name.trim() || input.file.name,
      createdAt: now,
      updatedAt: now,
      media: {
        kind: input.handle ? "handle" : "blob",
        name: input.file.name,
        type: input.file.type,
        size: input.file.size,
        lastModified: input.file.lastModified,
      },
    };
    const operation: CreateProjectOperation = {
      id: operationId,
      projectId,
      clientId: this.clientId,
      clientLabel: this.clientLabel,
      lamport: this.nextLamport(0),
      wallTime: now,
      parents: [],
      type: "project.create",
      project,
    };
    try {
      await this.storage.appendOperation(operation, [operationId]);
      await this.storage.putMedia(projectId, {
        reference: project.media,
        blob: input.handle ? undefined : input.file,
        handle: input.handle,
      });
    } catch (error) {
      throw normalizeStorageError(error);
    }
    await this.openProject(projectId);
    return projectId;
  }

  async openProject(projectId: string): Promise<ReducedProjectState> {
    this.currentProjectId = projectId;
    return this.reloadCurrentProject();
  }

  closeProject(): void {
    this.currentProjectId = null;
    this.operations = [];
    this.state = reduceOperations([]);
    this.lamport = 0;
  }

  renameProject(name: string): Promise<void> {
    return this.commitOperation({
      type: "project.rename",
      name,
    });
  }

  setPosition(position: string): Promise<void> {
    return this.commitOperation({
      type: "position.set",
      position: asMicrosecondString(position),
    });
  }

  addAnnotation(input: AnnotationInput): Promise<string> {
    validateInterval(input.start, input.end);
    const now = new Date().toISOString();
    const id = createStableId("annotation");
    const annotation: Annotation = {
      id,
      start: asMicrosecondString(input.start),
      end: asMicrosecondString(input.end),
      author: input.author.trim() || this.clientLabel,
      status: input.status,
      tags: normalizeTags(input.tags),
      body: input.body.trim(),
      createdAt: now,
      updatedAt: now,
      ...(this.state.project?.redactedFrom ? { external: true } : {}),
    };
    return this.commitOperation({ type: "annotation.add", annotation }).then(
      () => id,
    );
  }

  updateAnnotation(id: string, patch: Partial<AnnotationInput>): Promise<void> {
    return this.commitOperation(async () => {
      const existing = this.getAnnotationOrThrow(id);
      if (existing.redactedReference) {
        throw new Error("脱敏参考批注不可修改，它们仅用于定位参考");
      }
      const next: Annotation = {
        ...existing,
        start: patch.start ? asMicrosecondString(patch.start) : existing.start,
        end: patch.end ? asMicrosecondString(patch.end) : existing.end,
        author: patch.author?.trim() || existing.author,
        status: patch.status ?? existing.status,
        tags: patch.tags ? normalizeTags(patch.tags) : existing.tags,
        body: patch.body === undefined ? existing.body : patch.body.trim(),
        updatedAt: new Date().toISOString(),
      };
      validateInterval(next.start, next.end);
      return { type: "annotation.update", annotation: next };
    });
  }

  deleteAnnotation(id: string): Promise<void> {
    const existing = this.getAnnotationOrThrow(id);
    if (existing.redactedReference) {
      return Promise.reject(
        new Error("脱敏参考批注不可删除，它们仅用于定位参考"),
      );
    }
    return this.commitOperation({
      type: "annotation.delete",
      annotationId: id,
      at: new Date().toISOString(),
    });
  }

  resolveConflict(annotationId: string, annotation: Annotation): Promise<void> {
    return this.commitOperation({
      type: "conflict.resolve",
      annotationId,
      annotation: { ...annotation, updatedAt: new Date().toISOString() },
    });
  }

  getAnnotation(id: string): Annotation | null {
    const operation = this.state.annotations.get(id);
    if (!operation) return null;
    if (
      operation.type === "annotation.add" ||
      operation.type === "annotation.update" ||
      operation.type === "conflict.resolve"
    ) {
      return operation.annotation;
    }
    return null;
  }

  getMedia() {
    if (!this.currentProjectId) return Promise.resolve(null);
    return this.storage.getMedia(this.currentProjectId);
  }

  async replaceMediaReference(
    blob: Blob | undefined,
    handle?: FileSystemFileHandle,
  ): Promise<void> {
    if (!this.state.project || !this.currentProjectId)
      throw new Error("项目尚未打开");
    const reference = this.state.project.media;
    await this.storage.putMedia(this.currentProjectId, {
      reference,
      blob,
      handle,
    });
  }

  exportPackage(mediaFingerprint: MediaFingerprint): ReviewPackage {
    if (!this.state.project) throw new Error("项目尚未打开");
    const reviewPackage = buildReviewPackage({
      clientId: this.clientId,
      clientLabel: this.clientLabel,
      project: {
        id: this.state.project.id,
        name: this.state.project.name,
        createdAt: this.state.project.createdAt,
        media: this.state.project.media,
        timelineDuration: this.state.project.timelineDuration,
        redactedFrom: this.state.project.redactedFrom,
      },
      mediaFingerprint,
      operations: this.operations,
      approvedSnapshotIds: this.state.approvedSnapshotIds,
    });
    if (this.state.project.redactedFrom) {
      const createOperation = this.operations.find(
        (operation) => operation.type === "project.create",
      );
      const source: RedactedPackageSource = {
        projectId: this.state.project.redactedFrom.projectId,
        snapshotId: this.state.project.redactedFrom.snapshotId,
        snapshotLabel: "外部反馈",
        sourcePackageId: this.state.project.redactedFrom.sourcePackageId,
        sourceHeadIds: createOperation
          ? [...createOperation.parents]
          : [...this.state.headIds],
      };
      markRedactedFeedbackPackage(reviewPackage, source);
    }
    return reviewPackage;
  }

  exportRedactedPackage(
    snapshotId: string,
    mediaFingerprint: MediaFingerprint,
  ): ReviewPackage {
    const snapshotRecord = this.state.snapshots.find(
      (item) => item.snapshot.snapshotId === snapshotId,
    );
    if (!snapshotRecord) throw new Error(`审批快照不存在: ${snapshotId}`);
    if (snapshotRecord.withdrawn)
      throw new Error("不能从已撤回的审批快照导出脱敏包");
    if (!this.state.project) throw new Error("项目尚未打开");
    const timelineDuration =
      snapshotRecord.snapshot.timelineDuration ??
      this.state.project.timelineDuration ??
      inferTimelineDuration(
        Object.values(snapshotRecord.snapshot.annotationStates).filter(
          (annotation) => !annotation.deleted,
        ),
        this.state.position,
      );
    const reviewPackage = buildRedactedReviewPackage({
      clientId: this.clientId,
      project: this.state.project,
      snapshot: snapshotRecord.snapshot,
      fingerprintValue: mediaFingerprint.value,
      timelineDuration,
    });
    assertRedactedPackageSafety(reviewPackage);
    return reviewPackage;
  }

  isExternalRedactedProject(): boolean {
    return this.state.project?.media.kind === "redacted";
  }

  getPackageKind(reviewPackage: ReviewPackage) {
    return getPackageKind(reviewPackage);
  }

  getHeadIds(): string[] {
    return computeHeadIds(this.operations);
  }

  async previewImport(reviewPackage: ReviewPackage): Promise<{
    targetProjectId: string;
    newCount: number;
    existingCount: number;
    targetExists: boolean;
    canImport: boolean;
    reason?: string;
  }> {
    const prepared = await prepareImport({
      reviewPackage,
      existingProjectId: null,
      storage: this.storage,
    });
    const targetProjectId = prepared.targetProjectId;
    const targetExists = prepared.targetExists;
    const packageHasCreate = reviewPackage.operations.some(
      (op) => op.type === "project.create",
    );
    if (!targetExists && !packageHasCreate) {
      return {
        targetProjectId,
        newCount: prepared.newOperations.length,
        existingCount: prepared.existingOperations.length,
        targetExists,
        canImport: false,
        reason: "本地不存在该项目，且审阅包不包含项目创建操作",
      };
    }
    if (targetExists) {
      const localMedia = this.state.project?.media;
      const packageMedia = reviewPackage.manifest.project.media;
      if (
        localMedia &&
        (localMedia.size !== packageMedia.size ||
          localMedia.name !== packageMedia.name)
      ) {
        return {
          targetProjectId,
          newCount: prepared.newOperations.length,
          existingCount: prepared.existingOperations.length,
          targetExists,
          canImport: true,
          reason:
            "警告：本地项目媒体与审阅包记录的媒体名称或大小不一致，请确认是同一份素材",
        };
      }
    }
    return {
      targetProjectId,
      newCount: prepared.newOperations.length,
      existingCount: prepared.existingOperations.length,
      targetExists,
      canImport: true,
    };
  }

  async createImportController(
    reviewPackage: ReviewPackage,
  ): Promise<ImportController> {
    const prepared = await prepareImport({
      reviewPackage,
      existingProjectId: this.currentProjectId,
      storage: this.storage,
    });
    const existingIds = new Set(prepared.existingOperations.map((op) => op.id));
    return new ImportControllerImpl(
      this.storage,
      reviewPackage,
      prepared.targetProjectId,
      existingIds,
      prepared.existingOperations,
    );
  }

  async finalizeImport(): Promise<ReducedProjectState> {
    return this.reloadCurrentProject();
  }

  approveSnapshot(label: string): Promise<string> {
    return this.commitOperation((): OperationPayload => {
      if (!this.state.project) throw new Error("项目尚未打开");
      if (this.state.project.media.kind === "redacted") {
        throw new Error("外部脱敏项目不能创建审批快照，审批仅在原项目中进行");
      }
      const snapshotId = createStableId("snapshot");
      const currentAnnotations = getCurrentAnnotations(this.state);
      const annotationStates: Record<string, Annotation> = {};
      currentAnnotations.forEach((annotation, id) => {
        annotationStates[id] = annotation;
      });
      const snapshot: ApprovalSnapshot = {
        snapshotId,
        label: label.trim() || `审批于 ${new Date().toLocaleString()}`,
        approvedAt: new Date().toISOString(),
        approvedBy: this.clientLabel,
        position: this.state.position,
        timelineDuration: this.state.project?.timelineDuration,
        headIds: [...this.state.headIds],
        annotationStates,
      };
      return { type: "snapshot.approve", snapshot };
    }).then(() => {
      const latest = this.state.snapshots.at(-1);
      return latest?.snapshot.snapshotId ?? "";
    });
  }

  withdrawApproval(snapshotId: string, reason: string): Promise<void> {
    return this.commitOperation({
      type: "snapshot.withdraw",
      snapshotId,
      reason: reason.trim() || "撤回审批",
      at: new Date().toISOString(),
    });
  }

  compareWithSnapshot(snapshotId: string): VersionComparison | null {
    return compareWithApprovedSnapshot(this.state, snapshotId);
  }

  getLineage(): string[] {
    return this.operations.map((op) => op.id).sort();
  }

  analyzeIncomingPackage(reviewPackage: ReviewPackage): {
    commonAncestorCount: number;
    localOnlyCount: number;
    incomingOnlyCount: number;
    latestApprovedSnapshotId: string | null;
    diffsAgainstApproved: VersionComparison | null;
  } {
    const analysis = findCommonAncestorOperations(
      this.operations,
      reviewPackage.operations,
    );
    const latestApproved = [...this.state.snapshots]
      .filter((s) => !s.withdrawn)
      .sort((a, b) =>
        b.snapshot.approvedAt.localeCompare(a.snapshot.approvedAt),
      )[0];
    let diffsAgainstApproved: VersionComparison | null = null;
    if (latestApproved) {
      const mergedState = reduceOperations(analysis.merged);
      diffsAgainstApproved = compareWithApprovedSnapshot(
        mergedState,
        latestApproved.snapshot.snapshotId,
      );
    }
    return {
      commonAncestorCount: analysis.common.length,
      localOnlyCount: analysis.localOnly.length,
      incomingOnlyCount: analysis.incomingOnly.length,
      latestApprovedSnapshotId: latestApproved?.snapshot.snapshotId ?? null,
      diffsAgainstApproved,
    };
  }

  private getAnnotationOrThrow(id: string): Annotation {
    const annotation = this.getAnnotation(id);
    if (!annotation) throw new Error(`批注不存在: ${id}`);
    return annotation;
  }

  private async reloadCurrentProject(): Promise<ReducedProjectState> {
    if (!this.currentProjectId) return this.state;
    const operations = await this.storage.getOperations(this.currentProjectId);
    this.operations = operations;
    this.state = reduceOperations(operations);
    this.lamport = this.state.maxLamport;
    this.notify();
    return this.state;
  }

  private commitOperation(
    factory:
      | OperationPayload
      | (() => OperationPayload | Promise<OperationPayload>),
  ): Promise<void> {
    const run = async () => {
      if (!this.state.project) throw new Error("项目尚未打开");
      const payload = typeof factory === "function" ? await factory() : factory;
      const now = new Date().toISOString();
      const operation = {
        ...payload,
        id: createStableId("operation"),
        projectId: this.state.project.id,
        clientId: this.clientId,
        clientLabel: this.clientLabel,
        lamport: this.nextLamport(this.state.maxLamport),
        wallTime: now,
        parents: [...this.state.headIds],
      } as Operation;
      try {
        await this.storage.appendOperation(operation, [operation.id]);
        this.operations.push(operation);
        this.state = reduceOperations(this.operations);
        this.lamport = this.state.maxLamport;
        this.notify();
      } catch (error) {
        await this.reloadCurrentProject();
        throw normalizeStorageError(error);
      }
    };
    this.commitQueue = this.commitQueue.then(run, run);
    return this.commitQueue;
  }

  private nextLamport(currentMax: number): number {
    this.lamport = Math.max(this.lamport, currentMax) + 1;
    return this.lamport;
  }

  private notify(): void {
    this.revision += 1;
    this.listeners.forEach((listener) => listener());
  }
}

import type { Annotation } from '../model/annotations';
import type {
  ApprovalSnapshot,
  CreateProjectOperation,
  Operation,
  ProjectInfo
} from '../model/operations';
import type {
  RedactedPackageSource,
  ReviewPackage,
  ReviewPackageKind
} from '../model/reviewPackage';
import { asMicrosecondString, type MicrosecondString } from '../model/time';
import { buildReviewPackage } from './reviewPackageService';

const EXTERNAL_CLIENT_LABEL = '外部审阅（已脱敏）';
const REDACTED_AUTHOR = '已脱敏参考';
const REDACTED_BODY = '此区间来自已批准快照，原始作者与说明已脱敏。';
const REDACTED_MEDIA_NAME = '媒体文件（未包含）';
const REDACTED_MEDIA_TYPE = 'application/octet-stream';

export interface BuildRedactedPackageInput {
  clientId: string;
  project: ProjectInfo;
  snapshot: ApprovalSnapshot;
  fingerprintValue: string;
  timelineDuration?: MicrosecondString;
}

export function inferTimelineDuration(
  annotations: Annotation[],
  fallback?: MicrosecondString
): MicrosecondString {
  let max = fallback ? BigInt(fallback) : 0n;
  for (const annotation of annotations) {
    const end = BigInt(annotation.end);
    if (end > max) max = end;
  }
  if (max === 0n) max = 1n;
  return max.toString() as MicrosecondString;
}

function redactAnnotation(
  annotation: Annotation,
  snapshotId: string,
  lamport: number,
  projectId: string,
  now: string,
  parents: string[]
): { operation: Operation; externalId: string } {
  const externalId = `annotation_ext_${lamport.toString(36)}_${annotation.id.split('_').slice(-1)[0]}`;
  const redacted: Annotation = {
    id: externalId,
    start: annotation.start,
    end: annotation.end,
    author: REDACTED_AUTHOR,
    status: annotation.status,
    tags: [],
    body: REDACTED_BODY,
    createdAt: annotation.createdAt,
    updatedAt: annotation.updatedAt,
    redactedReference: true,
    sourceAnnotationId: annotation.id,
    sourceSnapshotId: snapshotId
  };
  return {
    externalId,
    operation: {
      id: `operation_redacted_${lamport.toString(36)}_${annotation.id.split('_').slice(-1)[0]}`,
      projectId,
      clientId: 'redacted-reference',
      clientLabel: EXTERNAL_CLIENT_LABEL,
      lamport,
      wallTime: now,
      parents,
      type: 'annotation.add',
      annotation: redacted
    }
  };
}

export function buildRedactedReviewPackage(input: BuildRedactedPackageInput): ReviewPackage {
  const now = new Date().toISOString();
  const sourceAnnotations = Object.values(input.snapshot.annotationStates).filter(
    (annotation) => !annotation.deleted
  );
  const duration = input.timelineDuration ?? inferTimelineDuration(sourceAnnotations, input.snapshot.position);
  const redactedProject: ProjectInfo = {
    id: input.project.id,
    name: `${input.snapshot.label}（外部审阅）`,
    createdAt: input.project.createdAt,
    updatedAt: now,
    media: {
      kind: 'redacted',
      name: REDACTED_MEDIA_NAME,
      type: REDACTED_MEDIA_TYPE,
      size: 0
    },
    timelineDuration: duration,
    redactedFrom: {
      projectId: input.project.id,
      snapshotId: input.snapshot.snapshotId
    }
  };
  const source: RedactedPackageSource = {
    projectId: input.project.id,
    snapshotId: input.snapshot.snapshotId,
    snapshotLabel: input.snapshot.label,
    sourceHeadIds: [...input.snapshot.headIds]
  };
  const createOperation: CreateProjectOperation = {
    id: `operation_redacted_create_${input.snapshot.snapshotId}`,
    projectId: input.project.id,
    clientId: 'redacted-origin',
    clientLabel: EXTERNAL_CLIENT_LABEL,
    lamport: input.snapshot.headIds.length + 1,
    wallTime: now,
    parents: input.snapshot.headIds,
    type: 'project.create',
    project: redactedProject,
    position: input.snapshot.position
  };
  const referenceOperations: Operation[] = [];
  let nextLamport = createOperation.lamport + 1;
  for (const annotation of sourceAnnotations.sort((a, b) =>
    BigInt(a.start) < BigInt(b.start) ? -1 : BigInt(a.start) > BigInt(b.start) ? 1 : 0
  )) {
    const result = redactAnnotation(
      annotation,
      input.snapshot.snapshotId,
      nextLamport,
      input.project.id,
      now,
      [createOperation.id]
    );
    referenceOperations.push(result.operation);
    nextLamport += 1;
  }
  const operations = [createOperation, ...referenceOperations];
  const reviewPackage = buildReviewPackage({
    clientId: input.clientId,
    clientLabel: EXTERNAL_CLIENT_LABEL,
    project: {
      id: redactedProject.id,
      name: redactedProject.name,
      createdAt: redactedProject.createdAt,
      media: redactedProject.media,
      timelineDuration: redactedProject.timelineDuration,
      redactedFrom: redactedProject.redactedFrom
    },
    mediaFingerprint: {
      algorithm: 'sha-256',
      value: input.fingerprintValue
    },
    operations,
    approvedSnapshotIds: [input.snapshot.snapshotId]
  });
  reviewPackage.manifest.packageKind = 'redacted';
  reviewPackage.manifest.redactedFrom = {
    ...source,
    sourcePackageId: reviewPackage.manifest.packageId
  };
  return reviewPackage;
}

export function markRedactedFeedbackPackage(reviewPackage: ReviewPackage, source: RedactedPackageSource): void {
  reviewPackage.manifest.packageKind = 'redacted-feedback';
  reviewPackage.manifest.redactedFrom = source;
}

export function getPackageKind(reviewPackage: ReviewPackage): ReviewPackageKind {
  return reviewPackage.manifest.packageKind ?? 'full';
}

export interface NormalizedImport {
  operations: Operation[];
  skippedRedactedReferenceIds: Set<string>;
  reparentedExternalCount: number;
}

export function normalizeIncomingOperations(
  incoming: Operation[],
  existing: Operation[],
  source?: RedactedPackageSource
): NormalizedImport {
  if (!source) {
    return {
      operations: incoming,
      skippedRedactedReferenceIds: new Set(),
      reparentedExternalCount: 0
    };
  }
  const targetHasExistingProject = existing.some(
    (op) => op.type === 'project.create'
  );

  const skippedIds = new Set<string>();
  for (const operation of incoming) {
    if (
      operation.type === 'annotation.add' &&
      operation.annotation.redactedReference === true &&
      targetHasExistingProject
    ) {
      skippedIds.add(operation.id);
      continue;
    }
    if (operation.type === 'project.create' && targetHasExistingProject) {
      skippedIds.add(operation.id);
    }
  }

  const validParents = new Set<string>(source.sourceHeadIds);
  existing.forEach((op) => validParents.add(op.id));
  incoming.forEach((op) => {
    if (!skippedIds.has(op.id)) validParents.add(op.id);
  });

  const operations: Operation[] = [];
  let reparentedExternalCount = 0;

  for (const operation of incoming) {
    if (skippedIds.has(operation.id)) continue;

    const unknownParents = operation.parents.filter((parent) => !validParents.has(parent));
    if (unknownParents.length > 0) {
      reparentedExternalCount += 1;
      const knownParents = operation.parents.filter((parent) => validParents.has(parent));
      operations.push({
        ...operation,
        parents: knownParents.length > 0 ? knownParents : [...source.sourceHeadIds]
      });
    } else {
      operations.push(operation);
    }
  }
  return { operations, skippedRedactedReferenceIds: skippedIds, reparentedExternalCount };
}

export function assertRedactedPackageSafety(reviewPackage: ReviewPackage): void {
  for (const operation of reviewPackage.operations) {
    if (
      operation.type === 'annotation.add' ||
      operation.type === 'annotation.update' ||
      operation.type === 'conflict.resolve'
    ) {
      if (
        !operation.annotation.redactedReference &&
        operation.annotation.author !== REDACTED_AUTHOR
      ) {
        throw new Error('脱敏包中出现未脱敏批注作者，导出被拒绝');
      }
      if (!operation.annotation.redactedReference && operation.annotation.body !== REDACTED_BODY) {
        throw new Error('脱敏包中出现未脱敏批注正文，导出被拒绝');
      }
    }
  }
}

export function redactedPositionLabel(value: string): MicrosecondString {
  return asMicrosecondString(value);
}

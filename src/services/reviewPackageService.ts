import type {
  ParsedReviewPackage,
  ReviewPackage,
  ReviewPackageManifest,
} from "../model/reviewPackage";
import {
  REVIEW_PACKAGE_FORMAT,
  REVIEW_PACKAGE_VERSION,
} from "../model/reviewPackage";
import type { Operation } from "../model/operations";

export class InvalidPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPackageError";
  }
}

export interface ExportInput {
  clientId: string;
  clientLabel: string;
  project: ReviewPackageManifest["project"];
  mediaFingerprint: ReviewPackageManifest["mediaFingerprint"];
  operations: Operation[];
  approvedSnapshotIds?: string[];
}

export interface ImportPreview {
  package: ReviewPackage;
  packageId: string;
  projectId: string;
  projectName: string;
  exporter: ReviewPackageManifest["exporter"];
  exportedAt: string;
  operationCount: number;
  newOperationIds: string[];
  existingOperationIds: string[];
  mediaName: string;
  mediaFingerprint: string;
}

export function buildReviewPackage(input: ExportInput): ReviewPackage {
  const sorted = [...input.operations].sort((a, b) => {
    if (a.lamport !== b.lamport) return a.lamport - b.lamport;
    if (a.clientId !== b.clientId) return a.clientId.localeCompare(b.clientId);
    return a.id.localeCompare(b.id);
  });
  const headIds = computeHeadIds(sorted);
  const operationsChecksum = computeOperationsChecksum(sorted);
  const manifest: ReviewPackageManifest = {
    format: REVIEW_PACKAGE_FORMAT,
    version: REVIEW_PACKAGE_VERSION,
    packageId: createPackageId(),
    exportedAt: new Date().toISOString(),
    exporter: {
      clientId: input.clientId,
      clientLabel: input.clientLabel,
    },
    project: input.project,
    mediaFingerprint: input.mediaFingerprint,
    operationCount: sorted.length,
    headIds,
    operationsChecksum,
    lineage: sorted.map((op) => op.id).sort(),
    approvedSnapshotIds: input.approvedSnapshotIds ?? [],
  };
  return { manifest, operations: sorted };
}

export function serializePackage(reviewPackage: ReviewPackage): Blob {
  return new Blob([JSON.stringify(reviewPackage, null, 2)], {
    type: REVIEW_PACKAGE_FORMAT,
  });
}

export function downloadPackage(
  reviewPackage: ReviewPackage,
  filename?: string,
): void {
  const blob = serializePackage(reviewPackage);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download =
    filename ??
    `${reviewPackage.manifest.project.name}-${reviewPackage.manifest.packageId}.review.json`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function parsePackage(file: Blob): Promise<ParsedReviewPackage> {
  const text = await blobToText(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new InvalidPackageError(
      `审阅包不是有效的 JSON：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return validatePackage(parsed);
}

function blobToText(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") {
    return blob.text();
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("无法读取审阅包"));
    reader.readAsText(blob);
  });
}

export function validatePackage(value: unknown): ParsedReviewPackage {
  if (!value || typeof value !== "object") {
    throw new InvalidPackageError("审阅包根节点必须是对象");
  }
  const candidate = value as Partial<ReviewPackage>;
  const manifest = candidate.manifest as
    | (Partial<ReviewPackageManifest> & { version?: unknown })
    | undefined;
  const operations = candidate.operations;
  const rawVersion = manifest?.version as unknown;

  if (!manifest || typeof manifest !== "object") {
    throw new InvalidPackageError("审阅包缺少 manifest");
  }
  if (manifest.format !== REVIEW_PACKAGE_FORMAT) {
    throw new InvalidPackageError(
      `不支持的审阅包格式：${String(manifest.format)}`,
    );
  }
  if (rawVersion !== 1 && rawVersion !== 2) {
    throw new InvalidPackageError(`不支持的审阅包版本：${String(rawVersion)}`);
  }
  if (!manifest.packageId || typeof manifest.packageId !== "string") {
    throw new InvalidPackageError("审阅包缺少 packageId");
  }
  if (!manifest.exportedAt || typeof manifest.exportedAt !== "string") {
    throw new InvalidPackageError("审阅包缺少 exportedAt");
  }
  if (!manifest.exporter || typeof manifest.exporter !== "object") {
    throw new InvalidPackageError("审阅包缺少导出者信息");
  }
  if (!manifest.project || typeof manifest.project !== "object") {
    throw new InvalidPackageError("审阅包缺少项目元数据");
  }
  if (
    !manifest.mediaFingerprint ||
    typeof manifest.mediaFingerprint !== "object"
  ) {
    throw new InvalidPackageError("审阅包缺少媒体指纹");
  }
  if (manifest.mediaFingerprint.algorithm !== "sha-256") {
    throw new InvalidPackageError(
      `不支持的指纹算法：${String(manifest.mediaFingerprint.algorithm)}`,
    );
  }
  if (!Array.isArray(operations)) {
    throw new InvalidPackageError("审阅包缺少操作记录数组");
  }
  if (manifest.operationCount !== operations.length) {
    throw new InvalidPackageError(
      `操作记录数量不匹配：manifest=${manifest.operationCount}，实际=${operations.length}`,
    );
  }

  for (const operation of operations) {
    validateOperation(operation);
  }

  const sorted = [...(operations as Operation[])].sort((a, b) => {
    if (a.lamport !== b.lamport) return a.lamport - b.lamport;
    if (a.clientId !== b.clientId) return a.clientId.localeCompare(b.clientId);
    return a.id.localeCompare(b.id);
  });
  const checksum = computeOperationsChecksum(sorted);
  if (checksum !== manifest.operationsChecksum) {
    throw new InvalidPackageError(
      "操作记录校验和不匹配，审阅包可能已损坏或被篡改",
    );
  }

  const expectedHeads = computeHeadIds(sorted);
  if (
    !Array.isArray(manifest.headIds) ||
    manifest.headIds.length !== expectedHeads.length ||
    manifest.headIds.some((id, index) => id !== expectedHeads[index])
  ) {
    throw new InvalidPackageError("headIds 校验失败，审阅包可能已损坏");
  }

  const normalizedManifest: ReviewPackageManifest = {
    ...(manifest as ReviewPackageManifest),
    version: REVIEW_PACKAGE_VERSION,
    lineage: Array.isArray(manifest.lineage)
      ? manifest.lineage
          .filter((id): id is string => typeof id === "string")
          .sort()
      : sorted.map((op) => op.id).sort(),
    approvedSnapshotIds: Array.isArray(manifest.approvedSnapshotIds)
      ? manifest.approvedSnapshotIds.filter(
          (id): id is string => typeof id === "string",
        )
      : [],
  };

  const warnings: string[] = [];
  if (!sorted.some((op) => op.type === "project.create")) {
    warnings.push("审阅包不包含项目创建操作；仅可合并到已有项目");
  }
  if (rawVersion === 1) {
    warnings.push("审阅包为版本 1，缺少导出端谱系字段，已按操作记录补全");
  }

  return {
    package: {
      manifest: normalizedManifest,
      operations: sorted,
    },
    warnings,
  };
}

function validateOperation(value: unknown): asserts value is Operation {
  if (!value || typeof value !== "object") {
    throw new InvalidPackageError("存在非法操作记录");
  }
  const op = value as Record<string, unknown>;
  if (typeof op.id !== "string")
    throw new InvalidPackageError("操作记录缺少 id");
  if (typeof op.projectId !== "string")
    throw new InvalidPackageError("操作记录缺少 projectId");
  if (typeof op.clientId !== "string")
    throw new InvalidPackageError("操作记录缺少 clientId");
  if (typeof op.clientLabel !== "string")
    throw new InvalidPackageError("操作记录缺少 clientLabel");
  if (typeof op.lamport !== "number")
    throw new InvalidPackageError("操作记录缺少 lamport");
  if (typeof op.wallTime !== "string")
    throw new InvalidPackageError("操作记录缺少 wallTime");
  if (!Array.isArray(op.parents))
    throw new InvalidPackageError("操作记录缺少 parents");
  if (typeof op.type !== "string")
    throw new InvalidPackageError("操作记录缺少 type");
}

export function computeOperationsChecksum(operations: Operation[]): string {
  const canonical = operations
    .map((op) => JSON.stringify(op, Object.keys(op).sort()))
    .join("\n");
  let hash = 0x811c9dc5;
  for (let i = 0; i < canonical.length; i += 1) {
    hash ^= canonical.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function computeHeadIds(operations: Operation[]): string[] {
  const allIds = new Set(operations.map((op) => op.id));
  const heads = new Set(allIds);
  for (const op of operations) {
    for (const parent of op.parents) {
      if (allIds.has(parent)) heads.delete(parent);
    }
  }
  return Array.from(heads).sort();
}

function createPackageId(): string {
  if (globalThis.crypto?.randomUUID)
    return `pkg_${globalThis.crypto.randomUUID()}`;
  return `pkg_${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

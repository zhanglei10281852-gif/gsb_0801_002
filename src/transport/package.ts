/**
 * 审阅包（Review Package）的构建、解析与校验。
 *
 * 包是一个 JSON 文件，包含项目元数据、媒体指纹（不含媒体本体）和完整操作记录。
 * 校验和为对载荷规范化 JSON 的 SHA-256，确保包损坏时不会被导入。
 *
 * v3 起区分两种包：
 *  - full：完整事件包，携带完整操作记录；
 *  - redacted：从审批快照派生的脱敏包，不含媒体本体与内部作者真实身份，
 *    但保留批注 ID 与微秒定位，供外部审阅人围绕同一时间线给出意见。
 */
import type {
  FullReviewPackage,
  FullReviewPackagePayload,
  MediaFingerprint,
  PackageKind,
  ProjectEvent,
  ProjectMeta,
  RedactedAnnotation,
  RedactedReviewPackage,
  RedactedReviewPackagePayload,
  ReviewPackage,
} from '../types';

export const PACKAGE_FORMAT = 'media-review-package' as const;
export const PACKAGE_FORMAT_VERSION = 3;

export class PackageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageValidationError';
  }
}

/** 递归按 key 排序后序列化，保证校验和跨环境一致 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const pairs = keys.map(
    (k) => JSON.stringify(k) + ':' + canonicalJson((value as Record<string, unknown>)[k]),
  );
  return '{' + pairs.join(',') + '}';
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Text(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  return sha256Bytes(data);
}

async function sha256Bytes(data: BufferSource): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('当前环境不支持 crypto.subtle，无法计算校验和');
  }
  // 复制到当前 realm 的 Uint8Array，避免 jsdom/Node 跨 realm ArrayBuffer 被拒绝
  const copy = new Uint8Array(
    data instanceof ArrayBuffer ? data : data.buffer.slice(0),
  );
  const hash = await crypto.subtle.digest('SHA-256', copy);
  return toHex(hash);
}

export async function computeMediaFingerprint(
  blob: Blob,
  meta: { name: string; type: string },
): Promise<MediaFingerprint> {
  const buffer = await blob.arrayBuffer();
  const hash = await sha256Bytes(buffer);
  return {
    algorithm: 'sha256',
    hash,
    size: blob.size,
    name: meta.name,
    type: meta.type,
  };
}

/** 比对两个媒体指纹是否一致（大小与摘要都匹配） */
export function fingerprintMatches(a: MediaFingerprint | null, b: MediaFingerprint): boolean {
  if (!a) return false;
  return a.size === b.size && a.hash.toLowerCase() === b.hash.toLowerCase();
}

export interface BuildPackageInput {
  packageId: string;
  parentPackageId: string | null;
  baseSnapshotId: string | null;
  derivedFromRedactedPackageId: string | null;
  source: {
    instanceId: string;
    appVersion: string;
    projectName: string;
  };
  project: ProjectMeta;
  mediaFingerprint: MediaFingerprint;
  events: ProjectEvent[];
}

/** 构建完整审阅包：规范化载荷并计算校验和 */
export async function buildPackage(input: BuildPackageInput): Promise<FullReviewPackage> {
  const payload: FullReviewPackagePayload = {
    format: PACKAGE_FORMAT,
    formatVersion: PACKAGE_FORMAT_VERSION,
    packageKind: 'full',
    packageId: input.packageId,
    parentPackageId: input.parentPackageId,
    baseSnapshotId: input.baseSnapshotId,
    derivedFromRedactedPackageId: input.derivedFromRedactedPackageId,
    source: {
      instanceId: input.source.instanceId,
      exportedAt: Date.now(),
      appVersion: input.source.appVersion,
      projectName: input.source.projectName,
    },
    project: structuredClone(input.project),
    mediaFingerprint: structuredClone(input.mediaFingerprint),
    events: structuredClone(input.events).sort((a, b) => a.seq - b.seq),
  };
  const checksum = await sha256Text(canonicalJson(payload));
  return { ...payload, checksum };
}

/**
 * 将作者名映射为稳定但不可逆的别名（审阅人 A/B/C…）。
 * 同一作者在同一次脱敏中得到相同别名；映射表不随包导出。
 */
export function buildAuthorAliases(authors: string[]): Map<string, string> {
  const map = new Map<string, string>();
  let idx = 0;
  for (const author of authors) {
    const key = (author || '').trim() || '匿名';
    if (!map.has(key)) {
      map.set(key, `审阅人 ${String.fromCharCode(65 + idx)}`);
      idx++;
    }
  }
  return map;
}

export interface BuildRedactedPackageInput {
  packageId: string;
  parentPackageId: string | null;
  baseSnapshotId: string;
  source: {
    instanceId: string;
    appVersion: string;
    projectName: string;
  };
  project: ProjectMeta;
  mediaFingerprint: MediaFingerprint;
  annotations: Array<{
    id: string;
    startUs: string;
    endUs: string;
    author: string;
    status: RedactedAnnotation['status'];
    tags: string[];
    note: string;
  }>;
}

/**
 * 构建脱敏审阅包：从审批快照派生。
 * - 作者替换为别名（buildAuthorAliases），不导出真实作者；
 * - 保留批注 ID、微秒定位、tags、status、note，使外部审阅人能围绕同一时间线给意见；
 * - 保留媒体指纹以验证来源（但不含媒体本体）；
 * - 不携带完整事件日志，仅携带快照批注集合；
 * - 媒体指纹中的原始文件名替换为通用名，避免泄露内部命名。
 */
export async function buildRedactedPackage(
  input: BuildRedactedPackageInput,
): Promise<RedactedReviewPackage> {
  const aliasMap = buildAuthorAliases(input.annotations.map((a) => a.author));
  const redactedAnnotations: RedactedAnnotation[] = input.annotations.map((a) => ({
    id: a.id,
    startUs: a.startUs,
    endUs: a.endUs,
    authorAlias: aliasMap.get((a.author || '').trim() || '匿名') ?? '审阅人',
    status: a.status,
    tags: [...a.tags],
    note: a.note,
  }));

  // 脱敏项目元信息：保留 id/name/mediaKind/duration 以便反馈导回时匹配，
  // 但擦除内部媒体文件名与谱系指针。
  const redactedProject: ProjectMeta = {
    ...structuredClone(input.project),
    mediaName: 'source-media',
    lastPackageId: input.packageId,
    baseSnapshotId: input.baseSnapshotId,
    derivedFromRedactedPackageId: input.packageId,
  };

  // 媒体指纹保留 hash/size/type 用于校验，文件名替换为通用名
  const redactedFingerprint: MediaFingerprint = {
    ...structuredClone(input.mediaFingerprint),
    name: 'source-media',
  };

  const payload: RedactedReviewPackagePayload = {
    format: PACKAGE_FORMAT,
    formatVersion: PACKAGE_FORMAT_VERSION,
    packageKind: 'redacted',
    packageId: input.packageId,
    parentPackageId: input.parentPackageId,
    baseSnapshotId: input.baseSnapshotId,
    derivedFromSnapshotId: input.baseSnapshotId,
    source: {
      instanceId: input.source.instanceId,
      exportedAt: Date.now(),
      appVersion: input.source.appVersion,
      projectName: input.source.projectName,
    },
    project: redactedProject,
    mediaFingerprint: redactedFingerprint,
    annotations: redactedAnnotations,
    redactedAt: Date.now(),
  };
  const checksum = await sha256Text(canonicalJson(payload));
  return { ...payload, checksum };
}

export interface PackageSummary {
  packageKind: PackageKind;
  packageId: string;
  parentPackageId: string | null;
  baseSnapshotId: string | null;
  derivedFromSnapshotId: string | null;
  source: ReviewPackage['source'];
  project: ProjectMeta;
  mediaFingerprint: MediaFingerprint;
  eventCount: number;
  annotationCount: number;
  checksum: string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/**
 * 将旧版（v1/v2）完整包补齐为 v3 full 结构。
 * 在 checksum 校验通过之后调用，因此不会破坏校验。
 */
function upgradeFullPackage(
  obj: Record<string, unknown>,
): FullReviewPackagePayload {
  if (obj.packageKind === undefined) obj.packageKind = 'full';
  if (obj.parentPackageId === undefined) obj.parentPackageId = null;
  if (obj.baseSnapshotId === undefined) obj.baseSnapshotId = null;
  if (obj.derivedFromRedactedPackageId === undefined)
    obj.derivedFromRedactedPackageId = null;
  const project = obj.project as Record<string, unknown> | undefined;
  if (project) {
    if (project.lastPackageId === undefined) project.lastPackageId = null;
    if (project.baseSnapshotId === undefined) project.baseSnapshotId = null;
    if (project.derivedFromRedactedPackageId === undefined)
      project.derivedFromRedactedPackageId = null;
  }
  obj.formatVersion = PACKAGE_FORMAT_VERSION;
  return obj as unknown as FullReviewPackagePayload;
}

/** 解析并校验审阅包（结构 + 校验和），不写入任何存储 */
export async function parseAndVerifyPackage(text: string): Promise<{
  pkg: ReviewPackage;
  summary: PackageSummary;
}> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new PackageValidationError(
      '审阅包不是有效的 JSON 文件，可能已损坏：' + (err instanceof Error ? err.message : String(err)),
    );
  }

  if (!isObject(parsed)) {
    throw new PackageValidationError('审阅包结构无效');
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.format !== PACKAGE_FORMAT) {
    throw new PackageValidationError(`无法识别的包格式：${String(obj.format)}`);
  }
  const version = obj.formatVersion;
  if (version !== 1 && version !== 2 && version !== PACKAGE_FORMAT_VERSION) {
    throw new PackageValidationError(
      `不支持的包版本：${String(version)}（当前支持 1、2 与 ${PACKAGE_FORMAT_VERSION}）`,
    );
  }
  if (!obj.packageId || typeof obj.packageId !== 'string') {
    throw new PackageValidationError('包缺少 packageId');
  }
  if (!isObject(obj.source)) {
    throw new PackageValidationError('包缺少来源信息');
  }
  if (!isObject(obj.project)) {
    throw new PackageValidationError('包缺少项目元数据');
  }
  if (!isObject(obj.mediaFingerprint)) {
    throw new PackageValidationError('包缺少媒体指纹');
  }
  if (typeof obj.checksum !== 'string') {
    throw new PackageValidationError('包缺少校验和，文件可能已损坏');
  }

  // 判别包种类：v3 显式携带 packageKind；v1/v2 隐式为 full
  let packageKind: PackageKind;
  if (version === 3) {
    if (obj.packageKind !== 'full' && obj.packageKind !== 'redacted') {
      throw new PackageValidationError(
        `无法识别的包种类：${String(obj.packageKind)}`,
      );
    }
    packageKind = obj.packageKind;
    if (packageKind === 'full' && !Array.isArray(obj.events)) {
      throw new PackageValidationError('完整审阅包缺少操作记录');
    }
    if (packageKind === 'redacted' && !Array.isArray(obj.annotations)) {
      throw new PackageValidationError('脱敏审阅包缺少批注集合');
    }
  } else {
    if (!Array.isArray(obj.events)) {
      throw new PackageValidationError('审阅包缺少操作记录');
    }
    packageKind = 'full';
  }

  // 先校验 checksum（基于原始载荷，不做字段补齐）
  const { checksum, ...rawPayload } = obj;
  const expected = await sha256Text(canonicalJson(rawPayload));
  if (expected.toLowerCase() !== (checksum as string).toLowerCase()) {
    throw new PackageValidationError(
      '审阅包校验和不匹配，文件可能已损坏或被篡改。已中止导入，未写入任何数据。',
    );
  }

  let pkg: ReviewPackage;
  let summary: PackageSummary;

  if (packageKind === 'redacted') {
    const redacted = obj as unknown as RedactedReviewPackagePayload;
    if (typeof redacted.baseSnapshotId !== 'string') {
      throw new PackageValidationError('脱敏包缺少 baseSnapshotId');
    }
    pkg = { ...redacted, checksum: checksum as string };
    summary = {
      packageKind: 'redacted',
      packageId: redacted.packageId,
      parentPackageId: redacted.parentPackageId,
      baseSnapshotId: redacted.baseSnapshotId,
      derivedFromSnapshotId: redacted.derivedFromSnapshotId,
      source: redacted.source,
      project: redacted.project,
      mediaFingerprint: redacted.mediaFingerprint,
      eventCount: 0,
      annotationCount: redacted.annotations.length,
      checksum: checksum as string,
    };
  } else {
    const full = upgradeFullPackage(obj);
    // 补齐 project 新字段（upgradeFullPackage 已处理，但做一次类型保险）
    const project = full.project as unknown as Record<string, unknown>;
    if (project.derivedFromRedactedPackageId === undefined) {
      project.derivedFromRedactedPackageId = null;
    }
    pkg = { ...full, checksum: checksum as string };
    summary = {
      packageKind: 'full',
      packageId: full.packageId,
      parentPackageId: full.parentPackageId,
      baseSnapshotId: full.baseSnapshotId,
      derivedFromSnapshotId: null,
      source: full.source,
      project: full.project,
      mediaFingerprint: full.mediaFingerprint,
      eventCount: full.events.length,
      annotationCount: 0,
      checksum: checksum as string,
    };
  }

  return { pkg, summary };
}

/** 触发浏览器下载 */
export function downloadJson(data: unknown, filename: string): void {
  const text = JSON.stringify(data, null, 2);
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function safePackageFileName(projectName: string): string {
  const safe = projectName.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'review';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `${safe}-${stamp}.mrpack.json`;
}

/** 脱敏包文件名 */
export function safeRedactedPackageFileName(projectName: string): string {
  const safe = projectName.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80) || 'review';
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `${safe}-redacted-${stamp}.mrpack.json`;
}

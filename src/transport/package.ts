/**
 * 审阅包（Review Package）的构建、解析与校验。
 *
 * 包是一个 JSON 文件，包含项目元数据、媒体指纹（不含媒体本体）和完整操作记录。
 * 校验和为对载荷规范化 JSON 的 SHA-256，确保包损坏时不会被导入。
 */
import type {
  MediaFingerprint,
  ProjectEvent,
  ProjectMeta,
  ReviewPackage,
  ReviewPackagePayload,
} from '../types';

export const PACKAGE_FORMAT = 'media-review-package' as const;
export const PACKAGE_FORMAT_VERSION = 2;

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
  source: {
    instanceId: string;
    appVersion: string;
    projectName: string;
  };
  project: ProjectMeta;
  mediaFingerprint: MediaFingerprint;
  events: ProjectEvent[];
}

/** 构建审阅包：规范化载荷并计算校验和 */
export async function buildPackage(input: BuildPackageInput): Promise<ReviewPackage> {
  const payload: ReviewPackagePayload = {
    format: PACKAGE_FORMAT,
    formatVersion: PACKAGE_FORMAT_VERSION,
    packageId: input.packageId,
    parentPackageId: input.parentPackageId,
    baseSnapshotId: input.baseSnapshotId,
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

export interface PackageSummary {
  packageId: string;
  source: ReviewPackage['source'];
  project: ProjectMeta;
  mediaFingerprint: MediaFingerprint;
  eventCount: number;
  checksum: string;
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

  if (!parsed || typeof parsed !== 'object') {
    throw new PackageValidationError('审阅包结构无效');
  }
  const obj = parsed as Partial<ReviewPackage>;

  if (obj.format !== PACKAGE_FORMAT) {
    throw new PackageValidationError(`无法识别的包格式：${String(obj.format)}`);
  }
  if (obj.formatVersion !== 1 && obj.formatVersion !== PACKAGE_FORMAT_VERSION) {
    throw new PackageValidationError(
      `不支持的包版本：${String(obj.formatVersion)}（当前支持 1 与 ${PACKAGE_FORMAT_VERSION}）`,
    );
  }
  if (!obj.packageId || typeof obj.packageId !== 'string') {
    throw new PackageValidationError('包缺少 packageId');
  }
  if (!obj.source || typeof obj.source !== 'object') {
    throw new PackageValidationError('包缺少来源信息');
  }
  if (!obj.project || typeof obj.project !== 'object') {
    throw new PackageValidationError('包缺少项目元数据');
  }
  if (!obj.mediaFingerprint || typeof obj.mediaFingerprint !== 'object') {
    throw new PackageValidationError('包缺少媒体指纹');
  }
  if (!Array.isArray(obj.events)) {
    throw new PackageValidationError('包缺少操作记录');
  }
  if (typeof obj.checksum !== 'string') {
    throw new PackageValidationError('包缺少校验和，文件可能已损坏');
  }

  // 先校验 checksum（基于原始载荷，不做字段补齐）
  const { checksum, ...rawPayload } = obj as ReviewPackage;
  const expected = await sha256Text(canonicalJson(rawPayload));
  if (expected.toLowerCase() !== checksum.toLowerCase()) {
    throw new PackageValidationError(
      '审阅包校验和不匹配，文件可能已损坏或被篡改。已中止导入，未写入任何数据。',
    );
  }

  // 兼容 v1：补齐谱系字段与项目元数据新字段
  if (obj.parentPackageId === undefined) obj.parentPackageId = null;
  if (obj.baseSnapshotId === undefined) obj.baseSnapshotId = null;
  const project = obj.project as unknown as Record<string, unknown>;
  if (project.lastPackageId === undefined) project.lastPackageId = null;
  if (project.baseSnapshotId === undefined) project.baseSnapshotId = null;

  const pkg = obj as ReviewPackage;
  const summary: PackageSummary = {
    packageId: pkg.packageId,
    source: pkg.source,
    project: pkg.project,
    mediaFingerprint: pkg.mediaFingerprint,
    eventCount: pkg.events.length,
    checksum: pkg.checksum,
  };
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

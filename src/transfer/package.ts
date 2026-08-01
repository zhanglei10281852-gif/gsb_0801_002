/**
 * 审阅包格式：导出、校验、（反）序列化。
 *
 * 包内携带：项目元数据、媒体指纹（不含媒体本体）、完整操作记录（含全局 opId）。
 * 完整性：checksum = 对包体（不含 checksum/packageId 字段）的规范化 JSON 做 SHA-256。
 * 本模块只做纯计算，一切持久化读写经由 StorageAdapter。
 */

import { canonicalStringify, sha256HexOfText } from '../lib/hash';
import { isMicros, type Micros } from '../lib/time';
import type { Annotation, Approval, MediaKind, Op, Project, SanitizedOrigin } from '../lib/types';
import { ANNOTATION_STATUSES } from '../lib/types';

export const PACKAGE_FORMAT = 'field-review-package';
/** v2 起包内可携带审批 op；v1 包（无审批）仍可导入。 */
export const PACKAGE_VERSION = 2;
export const SUPPORTED_PACKAGE_VERSIONS = [1, 2];

export interface PackageMediaSection {
  name: string;
  size: number;
  kind: MediaKind;
  durationUs: Micros;
  /** 媒体内容指纹；导出方媒体缺失时为 null（导入方将跳过指纹校验）。 */
  sha256: string | null;
}

export interface ReviewPackage {
  format: typeof PACKAGE_FORMAT;
  version: number;
  /** = checksum，天然幂等键。 */
  packageId: string;
  exportedAtUs: Micros;
  origin: { machineId: string };
  project: Project;
  media: PackageMediaSection;
  /** 完整操作记录，按 seq 升序、从 1 连续。 */
  ops: Op[];
  /** 脱敏包标记：从指定审批快照派生时可验证的来源关系。 */
  sanitized?: SanitizedOrigin;
  checksum: string;
}

/** 组装包体并计算校验和。op 缺 opId 时按 legacy 规则补齐，保证可跨机器去重。 */
export async function sealPackage(input: {
  project: Project;
  media: PackageMediaSection;
  ops: Op[];
  machineId: string;
  exportedAtUs: Micros;
  sanitized?: SanitizedOrigin;
}): Promise<ReviewPackage> {
  const ops = normalizeOps(input.ops);
  const body: Omit<ReviewPackage, 'packageId' | 'checksum'> = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    exportedAtUs: input.exportedAtUs,
    origin: { machineId: input.machineId },
    project: input.project,
    media: input.media,
    ops,
    ...(input.sanitized ? { sanitized: input.sanitized } : {}),
  };
  const checksum = await sha256HexOfText(canonicalStringify(body));
  return { ...body, packageId: checksum, checksum };
}

/** 旧数据（首轮无 opId）按项目内顺序补齐全局标识；baseOpId 由 baseRev 精确推导。 */
function normalizeOps(ops: Op[]): Op[] {
  const sorted = [...ops].sort((a, b) => a.seq - b.seq);
  const opIdBySeq = new Map<number, string>();
  for (const op of sorted) {
    opIdBySeq.set(op.seq, op.opId ?? `legacy:${op.projectId}:${op.seq}`);
  }
  return sorted.map((op) => ({
    ...op,
    opId: opIdBySeq.get(op.seq)!,
    baseOpId:
      op.baseOpId !== undefined
        ? op.baseOpId
        : op.baseRev !== null
          ? (opIdBySeq.get(op.baseRev) ?? null)
          : null,
  }));
}

export function serializePackage(pkg: ReviewPackage): string {
  return JSON.stringify(pkg, null, 2);
}

export class PackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageError';
  }
}

/**
 * 解析并校验审阅包：结构、时间基准（整数微秒字符串）、op 连续性、校验和。
 * 任何一步失败都抛 PackageError —— 调用方据此保证「坏包零写入」。
 */
export async function parseAndValidatePackage(text: string): Promise<ReviewPackage> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PackageError('文件不是合法的 JSON，审阅包可能已损坏');
  }
  const pkg = raw as ReviewPackage;
  if (pkg?.format !== PACKAGE_FORMAT) throw new PackageError('不是本应用的审阅包文件');
  if (!SUPPORTED_PACKAGE_VERSIONS.includes(pkg.version)) {
    throw new PackageError(`不支持的包版本: ${pkg.version}`);
  }
  if (typeof pkg.checksum !== 'string' || typeof pkg.packageId !== 'string') {
    throw new PackageError('包缺少校验和信息');
  }
  validateProject(pkg.project);
  validateMedia(pkg.media);
  if (pkg.sanitized !== undefined) validateSanitized(pkg.sanitized);
  if (!Array.isArray(pkg.ops)) throw new PackageError('包内操作记录缺失');
  pkg.ops.forEach(validateOp);
  validateOpChain(pkg.ops);
  // 完整性校验：任何内容被篡改都会导致校验和不匹配。
  const { checksum, packageId, ...body } = pkg;
  const actual = await sha256HexOfText(canonicalStringify(body));
  if (actual !== checksum || packageId !== checksum) {
    throw new PackageError('校验和不匹配：审阅包已损坏或被篡改');
  }
  return pkg;
}

function validateProject(p: Project): void {
  if (!p || typeof p.id !== 'string' || typeof p.name !== 'string') {
    throw new PackageError('包内项目元数据不完整');
  }
  for (const field of ['durationUs', 'createdAtUs', 'updatedAtUs'] as const) {
    if (!isMicros(p[field])) throw new PackageError(`项目时间字段非法: ${field}`);
  }
}

function validateMedia(m: PackageMediaSection): void {
  if (!m || typeof m.name !== 'string' || !isMicros(m.durationUs)) {
    throw new PackageError('包内媒体指纹信息不完整');
  }
  if (m.sha256 !== null && !/^[0-9a-f]{64}$/.test(m.sha256 ?? '')) {
    throw new PackageError('媒体指纹格式非法');
  }
}

function validateSanitized(s: SanitizedOrigin): void {
  if (typeof s.approvalId !== 'string' || !s.approvalId) {
    throw new PackageError('脱敏包缺少来源审批标识');
  }
  if (!Number.isInteger(s.headSeq) || s.headSeq < 0) {
    throw new PackageError('脱敏包来源冻结点非法');
  }
  if (!/^[0-9a-f]{64}$/.test(s.snapshotHash)) {
    throw new PackageError('脱敏包来源快照哈希非法');
  }
}

function validateOp(op: Op, index: number): void {
  const at = `第 ${index + 1} 条操作`;
  if (!Number.isInteger(op.seq) || op.seq < 1) throw new PackageError(`${at}：seq 非法`);
  if (typeof op.opId !== 'string' || !op.opId) throw new PackageError(`${at}：缺少 opId`);
  if (!isMicros(op.createdAtUs)) throw new PackageError(`${at}：时间字段非法`);
  if (op.kind === 'annotation.put') {
    validateAnnotation(op.payload as Annotation, at);
  } else if (op.kind === 'approval.create') {
    validateApproval(op.payload as Approval, at);
  } else if (
    op.kind !== 'annotation.delete' &&
    op.kind !== 'project.update' &&
    op.kind !== 'approval.withdraw'
  ) {
    throw new PackageError(`${at}：未知操作类型 ${op.kind}`);
  }
}

function validateApproval(a: Approval, at: string): void {
  if (!a || typeof a.id !== 'string' || !a.id) throw new PackageError(`${at}：审批缺少 id`);
  if (typeof a.label !== 'string' || typeof a.approver !== 'string') {
    throw new PackageError(`${at}：审批元数据不完整`);
  }
  if (!isMicros(a.createdAtUs)) throw new PackageError(`${at}：审批时间字段非法`);
  if (!Array.isArray(a.annotations)) throw new PackageError(`${at}：审批快照内容缺失`);
  a.annotations.forEach((ann, i) => validateAnnotation(ann, `${at} 的快照第 ${i + 1} 条`));
}

function validateAnnotation(a: Annotation, at: string): void {
  if (!a || typeof a.id !== 'string' || !a.id) throw new PackageError(`${at}：批注缺少 id`);
  if (!isMicros(a.startUs) || !isMicros(a.endUs)) {
    throw new PackageError(`${at}：批注时间必须是整数微秒字符串`);
  }
  if (!ANNOTATION_STATUSES.includes(a.status)) throw new PackageError(`${at}：批注状态非法`);
}

/** 操作记录必须按 seq 从 1 连续，确保导出方没有遗漏历史。 */
function validateOpChain(ops: Op[]): void {
  const seqs = ops.map((o) => o.seq).sort((a, b) => a - b);
  for (let i = 0; i < seqs.length; i++) {
    if (seqs[i] !== i + 1) throw new PackageError('操作记录不连续，审阅包不完整');
  }
}

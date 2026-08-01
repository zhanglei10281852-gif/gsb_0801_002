import type { Operation } from './oplog';
import { canonicalize, fnv1a64Hex } from './hash';

/**
 * Review package (handoff between offline machines)
 * -----------------------------------------------------------------------------
 * Two field crews hand a review project back and forth on machines that never
 * share a network. The package is a single self-describing JSON document that
 * carries:
 *
 *   - project metadata (id, name, timestamps),
 *   - the media FINGERPRINT (id, name, size, content hash) — NOT the bytes, so
 *     the package stays small; the receiver re-attaches the same local file and
 *     we verify it matches,
 *   - the COMPLETE operation log (see oplog.ts).
 *
 * Because the log is the source of truth, importing a package is just "merge
 * these ops": the existing reducer preserves the integer-microsecond time base,
 * stable annotation ids, and the baseRev conflict rule for free. Re-importing
 * the same package is idempotent because ops de-dup by their globally-unique
 * opId.
 *
 * Integrity: `checksum` is FNV-1a over the canonical JSON of everything else in
 * the package. A receiver recomputes it before applying anything, so a
 * truncated or corrupted package is rejected up front — never half-applied.
 */

export const PACKAGE_FORMAT = 'mrvpkg';
export const PACKAGE_VERSION = 2;

export interface MediaFingerprint {
  mediaId: string;
  name: string;
  mime: string;
  size: number;
  kind: 'video' | 'audio';
  /** Content hash of the media bytes (fnv1a64), or null if unknown at export. */
  contentHash: string | null;
  durationMicros: string | null;
}

export interface PackageProvenance {
  /** Free-text crew/machine label so the receiver sees where it came from. */
  exportedBy: string;
  /** The exporting window/session origin (op author namespace). */
  exportedByOrigin: string;
  /** Wall-clock (ms epoch) the package was built. */
  exportedAt: number;
  /** App/tool label for diagnostics. */
  tool: string;
}

/**
 * Package genealogy. Every export mints a fresh `packageId` and records the
 * `parents` — the package ids this project already knew about (from prior
 * exports/merges). Walking parents lets a receiver find the COMMON ANCESTOR of
 * an incoming package that was built from an older version, so it can merge it
 * as a branch instead of overwriting. `approvedIds` lists the approval snapshot
 * ids known at export time, so the receiver can relate the branch to approvals.
 */
export interface PackageLineage {
  packageId: string;
  parents: string[];
  approvedIds: string[];
}

export interface PackageBody {
  format: typeof PACKAGE_FORMAT;
  version: number;
  project: {
    id: string;
    name: string;
    createdAt: number;
  };
  media: MediaFingerprint | null;
  provenance: PackageProvenance;
  lineage: PackageLineage;
  /** Total ops carried; lets a receiver show progress before parsing all. */
  opCount: number;
  /** The complete, ordered operation log. */
  ops: Operation[];
}

export interface ReviewPackage extends PackageBody {
  /** FNV-1a over canonicalize(body-without-checksum). Verifies integrity. */
  checksum: string;
}

export interface PackageVerification {
  ok: boolean;
  /** Machine-readable reason when not ok. */
  reason?:
    | 'not-an-object'
    | 'bad-format'
    | 'unsupported-version'
    | 'missing-checksum'
    | 'checksum-mismatch'
    | 'malformed-ops';
  message?: string;
  /** The recomputed checksum (present even on mismatch, for display/logs). */
  computedChecksum?: string;
}

/** Compute the checksum over the package body (everything except `checksum`). */
export function computeChecksum(body: PackageBody): string {
  return fnv1a64Hex(canonicalize(body));
}

export interface BuildPackageInput {
  project: { id: string; name: string; createdAt: number };
  media: MediaFingerprint | null;
  ops: Operation[];
  provenance: PackageProvenance;
  lineage: PackageLineage;
}

/** Assemble a signed (checksummed) review package. */
export function buildPackage(input: BuildPackageInput): ReviewPackage {
  const body: PackageBody = {
    format: PACKAGE_FORMAT,
    version: PACKAGE_VERSION,
    project: input.project,
    media: input.media,
    provenance: input.provenance,
    lineage: input.lineage,
    opCount: input.ops.length,
    ops: input.ops,
  };
  return { ...body, checksum: computeChecksum(body) };
}

/** Serialize to the on-disk string form. */
export function serializePackage(pkg: ReviewPackage): string {
  return JSON.stringify(pkg);
}

export interface ParseResult {
  pkg: ReviewPackage | null;
  verification: PackageVerification;
}

/**
 * Parse + verify a package string WITHOUT applying it. Returns the parsed
 * package only when the structure, version, and checksum all validate, so the
 * importer never has to guard against malformed input mid-merge.
 */
export function parseAndVerify(raw: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      pkg: null,
      verification: { ok: false, reason: 'not-an-object', message: '不是有效的 JSON' },
    };
  }
  const verification = verify(parsed);
  return { pkg: verification.ok ? (parsed as ReviewPackage) : null, verification };
}

/** Structural + checksum verification of an already-parsed value. */
export function verify(parsed: unknown): PackageVerification {
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'not-an-object', message: '包不是有效的对象' };
  }
  const p = parsed as Partial<ReviewPackage>;
  if (p.format !== PACKAGE_FORMAT) {
    return { ok: false, reason: 'bad-format', message: '不是审阅包格式' };
  }
  if (p.version !== PACKAGE_VERSION) {
    return {
      ok: false,
      reason: 'unsupported-version',
      message: `不支持的包版本：${String(p.version)}`,
    };
  }
  if (typeof p.checksum !== 'string' || p.checksum.length === 0) {
    return { ok: false, reason: 'missing-checksum', message: '缺少校验和' };
  }
  if (!Array.isArray(p.ops)) {
    return { ok: false, reason: 'malformed-ops', message: '操作记录缺失或损坏' };
  }
  if (
    !p.lineage ||
    typeof p.lineage !== 'object' ||
    typeof (p.lineage as PackageLineage).packageId !== 'string' ||
    !Array.isArray((p.lineage as PackageLineage).parents)
  ) {
    return { ok: false, reason: 'malformed-ops', message: '包谱系信息缺失或损坏' };
  }
  // Every op must at least have the identity/order fields the merge relies on.
  for (const op of p.ops) {
    if (
      !op ||
      typeof op !== 'object' ||
      typeof (op as Operation).opId !== 'string' ||
      typeof (op as Operation).seq !== 'number' ||
      typeof (op as Operation).kind !== 'string'
    ) {
      return { ok: false, reason: 'malformed-ops', message: '存在结构损坏的操作记录' };
    }
  }
  const { checksum, ...body } = p as ReviewPackage;
  const computed = computeChecksum(body as PackageBody);
  if (computed !== checksum) {
    return {
      ok: false,
      reason: 'checksum-mismatch',
      message: '校验和不匹配，包可能已损坏或被截断',
      computedChecksum: computed,
    };
  }
  return { ok: true, computedChecksum: computed };
}

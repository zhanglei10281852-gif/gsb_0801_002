import type { Operation } from './oplog';
import type { ApprovalSnapshot, Annotation } from './model';
import type { MediaFingerprint, RedactionInfo } from './reviewPackage';
import { newId } from './ids';

/**
 * Redacted review package derivation (external collaboration)
 * -----------------------------------------------------------------------------
 * For OUTSIDE reviewers we must not expose the raw media or internal author
 * identities, yet they still have to comment around the SAME timeline. So we
 * derive a redacted package FROM a specific, immutable approval snapshot:
 *
 *   - The op log is RECONSTRUCTED from the snapshot's frozen annotations, not
 *     copied from the internal history. That means no internal edit history and
 *     no real author names leak — every op is authored under a stable alias
 *     ("复核员A/B/…") and media identity (file name / content hash / size) is
 *     stripped, keeping only the duration so the external timeline still lines
 *     up. Annotation STABLE IDs and their integer-microsecond bounds are kept
 *     verbatim, so external comments target exactly the same positions and the
 *     package can be reconnected to the origin project's genealogy.
 *
 *   - Synthetic ops are given seq numbers ABOVE the export frontier (baseSeq).
 *     This is what makes round-tripping safe: when the external feedback comes
 *     back and is merged into the ORIGIN project, each synthetic
 *     `annotation.create` sorts AFTER the project's own create for the same id,
 *     so it is a harmless no-op (the id already exists) — it can never rewrite
 *     or duplicate approved content. Only genuine external feedback (new ids, or
 *     edits whose baseRev no longer matches) takes effect, the latter surfacing
 *     as a normal conflict for manual handling.
 *
 * The result is a normal ReviewPackage: checksum-verifiable, importable through
 * the same PackageImporter, and lineage-aware — no special import path needed.
 */

/** Op origin stamped on redacted baseline ops (never a real window id). */
export const REDACTED_ORIGIN = 'redacted';
/** Author alias used for structural ops (project/media) that have no reviewer. */
export const REDACTED_TEAM = '内部团队（脱敏）';

export interface RedactedDerivation {
  /** The reconstructed, redacted op log (a valid Operation[] to build/import). */
  ops: Operation[];
  /** Redacted media fingerprint (duration only), or null when no media. */
  media: MediaFingerprint | null;
  /** Provenance of the redaction for the receiver + UI. */
  redaction: RedactionInfo;
}

/**
 * Map each distinct real author appearing in the snapshot to a stable alias, in
 * deterministic (sorted-by-annotation-id) first-seen order, so the same snapshot
 * always redacts to the same aliases (stable checksum) and external reviewers
 * can still tell distinct reviewers apart without ever seeing real names.
 */
export function redactionAliasMap(
  annotations: Record<string, Annotation>,
): Map<string, string> {
  const map = new Map<string, string>();
  let n = 0;
  for (const id of Object.keys(annotations).sort()) {
    const author = annotations[id].author;
    if (!map.has(author)) {
      const letter = String.fromCharCode(65 + (n % 26));
      const wrap = n >= 26 ? String(Math.floor(n / 26)) : '';
      map.set(author, `复核员${letter}${wrap}`);
      n += 1;
    }
  }
  return map;
}

/**
 * Reconstruct a redacted op log that materializes exactly the frozen approval
 * snapshot, ready to be wrapped into a verifiable ReviewPackage. `baseSeq` must
 * be the current export frontier (max seq in the origin log) so synthetic ops
 * sort after everything the origin project already has.
 */
export function deriveRedactedPackageContent(
  approval: ApprovalSnapshot,
  projectId: string,
  projectName: string,
  baseSeq: number,
): RedactedDerivation {
  const aliases = redactionAliasMap(approval.annotations);
  const aliasFor = (author: string): string => aliases.get(author) ?? REDACTED_TEAM;

  let seq = baseSeq;
  const ts = approval.approvedAt;
  const env = (author: string) => ({
    opId: newId(),
    seq: (seq += 1),
    origin: REDACTED_ORIGIN,
    author,
    ts,
  });

  const ops: Operation[] = [];
  ops.push({ kind: 'project.create', projectId, projectName, ...env(REDACTED_TEAM) });

  // Media: keep only the DURATION (so the timeline length is known); strip name,
  // content hash and size so the source file cannot be identified.
  let media: MediaFingerprint | null = null;
  if (approval.media) {
    const m = approval.media;
    ops.push({
      kind: 'media.attach',
      media: { id: m.id, name: '（媒体已脱敏）', mime: m.mime, size: 0, lastModified: 0, kind: m.kind },
      ...env(REDACTED_TEAM),
    });
    if (m.durationMicros) {
      ops.push({ kind: 'media.duration', mediaId: m.id, durationMicros: m.durationMicros, ...env(REDACTED_TEAM) });
    }
    media = {
      mediaId: m.id,
      name: '（媒体已脱敏）',
      mime: m.mime,
      size: 0,
      kind: m.kind,
      contentHash: null,
      durationMicros: m.durationMicros,
    };
  }

  // One create per approved annotation, in deterministic id order. Stable id and
  // exact integer-micros bounds are preserved verbatim; only the author alias
  // and the fresh redaction provenance differ.
  for (const id of Object.keys(approval.annotations).sort()) {
    const a = approval.annotations[id];
    if (a.deleted) continue;
    ops.push({
      kind: 'annotation.create',
      annotationId: a.id,
      start: a.start,
      end: a.end,
      status: a.status,
      tags: [...a.tags],
      body: a.body,
      ...env(aliasFor(a.author)),
    });
  }

  const redaction: RedactionInfo = {
    redacted: true,
    fromApprovalId: approval.id,
    fromApprovalLabel: approval.label,
    approvedAt: approval.approvedAt,
    aliasNote: '作者与媒体信息已脱敏；批注的整数微秒定位与稳定标识保持不变。',
  };

  return { ops, media, redaction };
}

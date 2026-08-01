/**
 * 脱敏审阅包：从指定审批快照派生，供对外协作。
 *
 * 盲化规则（不暴露原始媒体与内部作者）：
 * - 媒体：名称/大小/指纹全部置空，仅保留类型与时长（批注定位所必需）
 * - 作者：批注 author、审批 approver、op 的 tabId、机器标识统一盲化为 '内部'
 * - 审批备注清空（可能含内部信息），批注内容与标签保留（协作所必需）
 *
 * 保留项（可验证的来源关系与定位）：
 * - opId / baseOpId / seq 原样保留 → 反馈送回时可重新接回原项目谱系
 * - 批注稳定 id 与整数微秒定位不变
 * - sanitized 块：来源审批 id + 冻结点 + 快照内容哈希，供导回时验证
 * - externalSalt：外部机器新批注 id 带盐，与内部 id 永不冲突
 */

import { canonicalStringify, sha256HexOfText } from '../lib/hash';
import { randomToken } from '../lib/ids';
import { wallClockNowUs } from '../lib/time';
import type { Annotation, Approval, Op, Project } from '../lib/types';
import type { StorageAdapter } from '../storage/adapter';
import { sealPackage, type ReviewPackage } from './package';

export const REDACTED_ACTOR = '内部';
export const REDACTED_MEDIA_NAME = 'redacted-media';

export async function buildSanitizedPackage(
  approvalId: string,
  adapter: StorageAdapter,
): Promise<ReviewPackage> {
  const { project, approval, ops } = await adapter.exportApprovalData(approvalId);
  const snapshotHash = await sha256HexOfText(canonicalStringify(approval.annotations));
  const sanitized = {
    approvalId: approval.id,
    headSeq: approval.headSeq,
    snapshotHash,
  };
  const salt = project.externalSalt ?? randomToken(6);

  const redactedProject: Project = {
    ...project,
    mediaName: REDACTED_MEDIA_NAME,
    mediaSize: 0,
    mediaSha256: undefined,
    originMachineId: undefined,
    externalSalt: salt,
    sanitizedFrom: sanitized,
  };

  const redactedOps = ops.map((op) => redactOp(op));

  return sealPackage({
    project: redactedProject,
    media: {
      name: REDACTED_MEDIA_NAME,
      size: 0,
      kind: project.mediaKind,
      durationUs: project.durationUs, // 时间线定位所必需，保留
      sha256: null,
    },
    ops: redactedOps,
    machineId: REDACTED_ACTOR,
    exportedAtUs: wallClockNowUs(),
    sanitized,
  });
}

function redactOp(op: Op): Op {
  let payload = op.payload;
  if (op.kind === 'annotation.put') {
    payload = { ...(op.payload as Annotation), author: REDACTED_ACTOR };
  } else if (op.kind === 'approval.create') {
    const a = op.payload as Approval;
    payload = {
      ...a,
      approver: REDACTED_ACTOR,
      note: '',
      annotations: a.annotations.map((x) => ({ ...x, author: REDACTED_ACTOR })),
    };
  }
  return { ...op, tabId: REDACTED_ACTOR, payload };
}

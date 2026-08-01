import type {
  Annotation,
  AnnotationDiff,
  BranchMergeAnalysis,
  ProjectEvent,
  VersionDiff,
} from "../types";
import { compareUs, maxUs, minUs, toUs } from "../lib/time";
import { clockLeq } from "../lib/vclock";
import { synthesizeClocks } from "./conflict";
import { reduceEvents, reduceSnapshotState } from "./reducer";

const COMPARE_FIELDS: (keyof Annotation)[] = [
  "startUs",
  "endUs",
  "author",
  "status",
  "tags",
  "note",
];

/** 比较两条批注，返回发生变化的字段名（tags 按集合比较） */
function diffAnnotation(a: Annotation, b: Annotation): string[] {
  const changed: string[] = [];
  for (const field of COMPARE_FIELDS) {
    if (field === "tags") {
      const at = new Set(a.tags);
      const bt = new Set(b.tags);
      if (at.size !== bt.size || [...at].some((t) => !bt.has(t))) {
        changed.push(field);
      }
    } else if (a[field] !== b[field]) {
      changed.push(field);
    }
  }
  return changed;
}

/**
 * 计算两组批注之间的差异。
 * 所有定位仍使用十进制微秒整数字符串。
 */
export function diffAnnotations(
  from: Annotation[],
  to: Annotation[],
  fromLabel: string,
  toLabel: string,
): VersionDiff {
  const fromMap = new Map(from.map((a) => [a.id, a]));
  const toMap = new Map(to.map((a) => [a.id, a]));

  const added: Annotation[] = [];
  const removed: Annotation[] = [];
  const modified: AnnotationDiff[] = [];

  for (const [id, b] of toMap) {
    const a = fromMap.get(id);
    if (!a) {
      added.push(b);
    } else {
      const changedFields = diffAnnotation(a, b);
      if (changedFields.length > 0) {
        modified.push({
          annotationId: id,
          kind: "modified",
          before: a,
          after: b,
          changedFields,
        });
      }
    }
  }
  for (const [id, a] of fromMap) {
    if (!toMap.has(id)) removed.push(a);
  }

  let affectedStart: string | null = null;
  let affectedEnd: string | null = null;
  const consider = (startUs: string, endUs: string) => {
    const s = toUs(startUs);
    const e = toUs(endUs);
    affectedStart = affectedStart === null ? s : minUs(affectedStart, s);
    affectedEnd = affectedEnd === null ? e : maxUs(affectedEnd, e);
  };
  for (const a of added) consider(a.startUs, a.endUs);
  for (const a of removed) consider(a.startUs, a.endUs);
  for (const m of modified) {
    if (m.after) consider(m.after.startUs, m.after.endUs);
    else if (m.before) consider(m.before.startUs, m.before.endUs);
  }

  return {
    fromLabel,
    toLabel,
    added,
    removed,
    modified,
    affectedRangeStartUs: affectedStart,
    affectedRangeEndUs: affectedEnd,
  };
}

/** 便捷：比较当前事件流全量状态与某个快照状态 */
export function diffCurrentVsSnapshot(
  events: ProjectEvent[],
  snapshotTipEventId: string,
  snapshotLabel: string,
): VersionDiff {
  const current = reduceEvents(events);
  const snap = reduceSnapshotState(events, snapshotTipEventId);
  return diffAnnotations(
    snap.annotations,
    Array.from(current.annotations.values()),
    snapshotLabel,
    "当前修订",
  );
}

/**
 * 分析传入审阅包与本地项目的分支关系。
 *
 * 共同祖先 = 本地与包都包含的「最新」事件（按 seq 排序后取最大 seq）。
 * 基于共同祖先分别计算 incomingDiff（包相对祖先新增）与 localDiff（本地相对祖先新增）。
 * 若本地在共同祖先之后还有未被包包含的事件，则为分支。
 */
export function analyzeBranchMerge(
  localEvents: ProjectEvent[],
  incomingEvents: ProjectEvent[],
  options: {
    baseSnapshotId: string | null;
    currentSnapshotId: string | null;
    snapshotTipBySnapshotId?: Map<string, string>;
  },
): BranchMergeAnalysis {
  const localWithClock = synthesizeClocks(localEvents);
  const incomingIds = new Set(incomingEvents.map((e) => e.id));
  const localIds = new Set(localWithClock.map((e) => e.id));

  // 共同祖先：两边都有的事件中 seq 最大的
  let commonAncestor: ProjectEvent | null = null;
  for (const e of localWithClock) {
    if (incomingIds.has(e.id)) {
      if (!commonAncestor || e.seq > commonAncestor.seq) {
        commonAncestor = e;
      }
    }
  }

  const commonAncestorEventId = commonAncestor?.id ?? null;

  // 计算祖先对应的快照
  let commonAncestorSnapshotId: string | null = null;
  if (commonAncestor && options.snapshotTipBySnapshotId) {
    for (const e of localWithClock) {
      if (
        e.type === "snapshot-approved" &&
        e.vclock &&
        commonAncestor.vclock &&
        clockLeq(e.vclock, commonAncestor.vclock)
      ) {
        if (
          !commonAncestorSnapshotId ||
          e.seq >
            (localWithClock.find((x) => x.id === commonAncestorSnapshotId)?.seq ?? -1)
        ) {
          commonAncestorSnapshotId = e.snapshotId;
        }
      }
    }
  }

  // 包内相对祖先的新增事件（不在本地的）
  const incomingNew = incomingEvents.filter((e) => !localIds.has(e.id));
  const localNew = commonAncestor
    ? localWithClock.filter(
        (e) =>
          e.id !== commonAncestor.id &&
          commonAncestor.vclock &&
          e.vclock &&
          !clockLeq(e.vclock, commonAncestor.vclock) &&
          !incomingIds.has(e.id),
      )
    : [];

  const isBranch = localNew.length > 0;

  let incomingDiff: VersionDiff | null = null;
  let localDiff: VersionDiff | null = null;

  if (commonAncestor) {
    const ancestorState = reduceSnapshotState(localWithClock, commonAncestor.id);
    if (incomingNew.length > 0) {
      const incomingCombined = [...localWithClock, ...incomingNew];
      const incomingState = reduceEvents(incomingCombined);
      incomingDiff = diffAnnotations(
        ancestorState.annotations,
        Array.from(incomingState.annotations.values()).filter((a) => {
          // 只统计包带来的变化：包新增事件涉及的批注
          const touchedByIncoming = new Set<string>();
          for (const e of incomingNew) {
            if (e.type === "annotation-created")
              touchedByIncoming.add(e.annotation.id);
            if (e.type === "annotation-updated")
              touchedByIncoming.add(e.annotationId);
            if (e.type === "annotation-deleted")
              touchedByIncoming.add(e.annotationId);
          }
          return touchedByIncoming.has(a.id);
        }),
        "共同祖先",
        "传入分支",
      );
    }
    if (localNew.length > 0) {
      const localState = reduceEvents(localWithClock);
      localDiff = diffAnnotations(
        ancestorState.annotations,
        Array.from(localState.annotations.values()).filter((a) => {
          const touchedByLocal = new Set<string>();
          for (const e of localNew) {
            if (e.type === "annotation-created")
              touchedByLocal.add(e.annotation.id);
            if (e.type === "annotation-updated")
              touchedByLocal.add(e.annotationId);
            if (e.type === "annotation-deleted")
              touchedByLocal.add(e.annotationId);
          }
          return touchedByLocal.has(a.id);
        }),
        "共同祖先",
        "本地修订",
      );
    }
  }

  return {
    commonAncestorEventId,
    commonAncestorSnapshotId,
    baseSnapshotId: options.baseSnapshotId,
    currentSnapshotId: options.currentSnapshotId,
    isBranch,
    incomingDiff,
    localDiff,
  };
}

/** 两个批注区间是否重叠（用于时间线差异高亮定位） */
export function rangesOverlap(
  aStart: string,
  aEnd: string,
  bStart: string,
  bEnd: string,
): boolean {
  return compareUs(aStart, bEnd) <= 0 && compareUs(bStart, aEnd) <= 0;
}

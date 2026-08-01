import type { Annotation, ProjectEvent } from "../types";
import { clocksConcurrent, mergeClocks, type VectorClock } from "../lib/vclock";
import { createEmptyState } from "./reducer";

export interface ConflictVariant {
  eventId: string;
  instanceId: string;
  wallClock: number;
  /** 人类可读的动作描述 */
  summary: string;
  /** 若选择该事件作为胜出方，批注最终的形态；null 表示被删除 */
  resultingAnnotation: Annotation | null;
}

export interface Conflict {
  annotationId: string;
  /** 触发冲突的并发事件（>=2） */
  events: ProjectEvent[];
  variants: ConflictVariant[];
}

function touchedAnnotationId(event: ProjectEvent): string | null {
  switch (event.type) {
    case "annotation-created":
      return event.annotation.id;
    case "annotation-updated":
    case "annotation-deleted":
      return event.annotationId;
    default:
      return null;
  }
}

function eventSummary(event: ProjectEvent): string {
  switch (event.type) {
    case "annotation-created":
      return `创建批注（作者：${event.annotation.author}）`;
    case "annotation-updated": {
      const fields = Object.keys(event.changes);
      return `修改字段：${fields.join("、")}`;
    }
    case "annotation-deleted":
      return "删除批注";
    default:
      return event.type;
  }
}

/**
 * 为缺失 vclock 的旧事件合成向量时钟。
 *
 * 旧事件通过 baseSeq 表达因果：事件产生时已观察到 seq <= baseSeq 的所有事件。
 * 按 seq 顺序处理，事件的时钟 = 「seq <= baseSeq 所有事件时钟的合并」再对自身实例 +1。
 * 已携带 vclock 的事件（导入包产生或新版本生成）直接采用。
 */
export function synthesizeClocks(events: ProjectEvent[]): ProjectEvent[] {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const result: ProjectEvent[] = new Array(sorted.length);
  // prefixMerged[i] = 合并 sorted[0..i] 的时钟（即处理完第 i 条后的全局时钟）
  const prefixMerged: VectorClock[] = [];
  let running: VectorClock = {};

  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    let clock: VectorClock;
    if (e.vclock && Object.keys(e.vclock).length > 0) {
      clock = { ...e.vclock };
    } else {
      // baseSeq 指向已观察到的最后一条事件（1-based），对应索引 baseSeq-1
      const baseIdx = e.baseSeq - 1;
      const baseClock = baseIdx >= 0 ? (prefixMerged[baseIdx] ?? {}) : {};
      clock = {
        ...baseClock,
        [e.instanceId]: (baseClock[e.instanceId] ?? 0) + 1,
      };
    }
    result[i] = { ...e, vclock: clock };
    running = mergeClocks(running, clock);
    prefixMerged[i] = running;
  }

  return result;
}

/** 两个事件是否并发（无 happened-before 关系），基于向量时钟 */
export function areConcurrent(a: ProjectEvent, b: ProjectEvent): boolean {
  if (a.instanceId === b.instanceId) {
    // 同一实例内按 seq 定序
    return false;
  }
  // 若事件携带向量时钟，使用向量时钟判定（支持跨机器合并）
  if (
    a.vclock &&
    b.vclock &&
    Object.keys(a.vclock).length + Object.keys(b.vclock).length > 0
  ) {
    return clocksConcurrent(a.vclock, b.vclock);
  }
  // 回退：基于 baseSeq 的同库并发判定（用于未携带 vclock 的原始事件）
  const aBeforeB = b.baseSeq >= a.seq;
  const bBeforeA = a.baseSeq >= b.seq;
  return !aBeforeB && !bBeforeA;
}

/** 并查集，用于将并发事件按批注聚成冲突组 */
class UnionFind {
  private parent = new Map<number, number>();
  find(x: number): number {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    let cur = x;
    while (this.parent.get(cur) !== cur) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }
  union(x: number, y: number): void {
    const rx = this.find(x);
    const ry = this.find(y);
    if (rx !== ry) this.parent.set(rx, ry);
  }
}

/**
 * 从事件序列中检测并发冲突。
 *
 * 已经被 conflict-resolved 事件丢弃的事件不会再产生冲突。
 */
export function detectConflicts(rawEvents: ProjectEvent[]): Conflict[] {
  const events = synthesizeClocks(rawEvents);

  const dropped = new Set<string>();
  for (const e of events) {
    if (e.type === "conflict-resolved") {
      for (const id of e.droppedEventIds) dropped.add(id);
    }
  }

  interface Indexed {
    event: ProjectEvent;
    index: number;
    annoId: string;
  }
  const relevant: Indexed[] = [];
  events.forEach((event, index) => {
    if (dropped.has(event.id)) return;
    const annoId = touchedAnnotationId(event);
    if (annoId) relevant.push({ event, index, annoId });
  });

  const byAnno = new Map<string, Indexed[]>();
  for (const item of relevant) {
    if (!byAnno.has(item.annoId)) byAnno.set(item.annoId, []);
    byAnno.get(item.annoId)!.push(item);
  }

  const conflicts: Conflict[] = [];

  for (const [annoId, items] of byAnno) {
    if (items.length < 2) continue;
    const uf = new UnionFind();
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        if (areConcurrent(items[i].event, items[j].event)) {
          uf.union(i, j);
        }
      }
    }

    const groups = new Map<number, Indexed[]>();
    for (let i = 0; i < items.length; i++) {
      const root = uf.find(i);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root)!.push(items[i]);
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue;
      const groupEvents = group
        .map((g) => g.event)
        .sort((a, b) => a.seq - b.seq);

      const variants: ConflictVariant[] = groupEvents.map((candidate) => {
        const losers = groupEvents
          .filter((e) => e.id !== candidate.id)
          .map((e) => e.id);
        const resulting = computeResultingAnnotation(
          events,
          losers,
          dropped,
          annoId,
        );
        return {
          eventId: candidate.id,
          instanceId: candidate.instanceId,
          wallClock: candidate.wallClock,
          summary: eventSummary(candidate),
          resultingAnnotation: resulting,
        };
      });

      conflicts.push({
        annotationId: annoId,
        events: groupEvents,
        variants,
      });
    }
  }

  return conflicts;
}

/**
 * 计算若丢弃 losers 后，指定批注的最终形态。
 */
function computeResultingAnnotation(
  events: ProjectEvent[],
  loserEventIds: string[],
  alreadyDropped: Set<string>,
  annoId: string,
): Annotation | null {
  const drop = new Set(alreadyDropped);
  for (const id of loserEventIds) drop.add(id);
  const state = createEmptyState();
  state.droppedEventIds = drop;

  for (const event of events) {
    if (drop.has(event.id)) continue;
    switch (event.type) {
      case "annotation-created":
        if (event.annotation.id === annoId) {
          state.annotations.set(annoId, structuredClone(event.annotation));
        }
        break;
      case "annotation-updated":
        if (event.annotationId === annoId) {
          const existing = state.annotations.get(annoId);
          if (existing) {
            state.annotations.set(annoId, {
              ...existing,
              ...event.changes,
              tags: event.changes.tags
                ? [...event.changes.tags]
                : existing.tags,
              updatedAt: event.wallClock,
            });
          }
        }
        break;
      case "annotation-deleted":
        if (event.annotationId === annoId) state.annotations.delete(annoId);
        break;
      default:
        break;
    }
  }
  return state.annotations.get(annoId) ?? null;
}

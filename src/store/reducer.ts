import type { Annotation, ProjectEvent, ProjectMeta } from "../types";
import { mergeClocks, type VectorClock } from "../lib/vclock";
import { synthesizeClocks } from "./conflict";

export interface ReducedState {
  meta: ProjectMeta | null;
  annotations: Map<string, Annotation>;
  /** 被显式删除的批注 ID 集合（用于冲突判定与重放） */
  tombstoned: Set<string>;
  playbackPositionUs: string;
  /** 已处理（已被解决冲突丢弃）的事件 ID 集合 */
  droppedEventIds: Set<string>;
  /** 所有事件合并后的向量时钟，用于新事件继承因果 */
  clock: VectorClock;
}

export function createEmptyState(): ReducedState {
  return {
    meta: null,
    annotations: new Map(),
    tombstoned: new Set(),
    playbackPositionUs: "0",
    droppedEventIds: new Set(),
    clock: {},
  };
}

function applyEvent(state: ReducedState, event: ProjectEvent): void {
  switch (event.type) {
    case "project-created":
      state.meta = structuredClone(event.meta);
      break;
    case "annotation-created":
      state.annotations.set(
        event.annotation.id,
        structuredClone(event.annotation),
      );
      state.tombstoned.delete(event.annotation.id);
      break;
    case "annotation-updated": {
      const existing = state.annotations.get(event.annotationId);
      if (!existing) break;
      state.annotations.set(event.annotationId, {
        ...existing,
        ...event.changes,
        tags: event.changes.tags ? [...event.changes.tags] : existing.tags,
        updatedAt: event.wallClock,
      });
      break;
    }
    case "annotation-deleted":
      state.annotations.delete(event.annotationId);
      state.tombstoned.add(event.annotationId);
      break;
    case "playback-moved":
      state.playbackPositionUs = event.positionUs;
      break;
    case "project-meta-updated":
      if (state.meta) {
        state.meta = {
          ...state.meta,
          ...event.changes,
          updatedAt: event.wallClock,
        };
      }
      break;
    case "conflict-resolved":
      for (const droppedId of event.droppedEventIds) {
        state.droppedEventIds.add(droppedId);
      }
      break;
  }
}

/**
 * 将一串事件重放为当前状态。
 *
 * 事件按 seq 顺序处理；被 conflict-resolved 事件标记为丢弃的事件
 * 不再参与状态构建，从而保证冲突解决结果持久生效。
 * 向量时钟在第一遍收集丢弃集合时也同步合并，第二遍重放时继续合并，
 * 使最终 clock 包含所有未丢弃事件的因果。
 */
export function reduceEvents(rawEvents: ProjectEvent[]): ReducedState {
  // 先合成 vclock 并按 seq 排序
  const events = synthesizeClocks(rawEvents).sort((a, b) => a.seq - b.seq);

  // 第一遍：收集丢弃集合
  const dropped = new Set<string>();
  for (const event of events) {
    if (event.type === "conflict-resolved") {
      for (const id of event.droppedEventIds) dropped.add(id);
    }
  }

  const state = createEmptyState();
  state.droppedEventIds = dropped;

  for (const event of events) {
    if (dropped.has(event.id)) continue;
    applyEvent(state, event);
    if (event.vclock) {
      state.clock = mergeClocks(state.clock, event.vclock);
    }
  }

  return state;
}

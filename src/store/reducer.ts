import type {
  Annotation,
  ApprovalSnapshot,
  ProjectEvent,
  ProjectMeta,
} from "../types";
import { clockLeq, mergeClocks, type VectorClock } from "../lib/vclock";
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
  /** 审批快照（按批准时间顺序） */
  snapshots: ApprovalSnapshot[];
  /** 事件 ID -> 事件 的索引，用于按 tipEventId 计算快照状态 */
  eventsById: Map<string, ProjectEvent>;
}

export function createEmptyState(): ReducedState {
  return {
    meta: null,
    annotations: new Map(),
    tombstoned: new Set(),
    playbackPositionUs: "0",
    droppedEventIds: new Set(),
    clock: {},
    snapshots: [],
    eventsById: new Map(),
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
    case "snapshot-approved": {
      const snapshot: ApprovalSnapshot = {
        snapshotId: event.snapshotId,
        name: event.name,
        approver: event.approver,
        note: event.note,
        tipEventId: event.tipEventId,
        approvedAt: event.approvedAt,
        withdrawn: false,
      };
      // 同一 snapshotId 可能因重放而重复，去重
      const idx = state.snapshots.findIndex(
        (s) => s.snapshotId === event.snapshotId,
      );
      if (idx >= 0) state.snapshots[idx] = snapshot;
      else state.snapshots.push(snapshot);
      break;
    }
    case "snapshot-withdrawn": {
      const snap = state.snapshots.find(
        (s) => s.snapshotId === event.snapshotId,
      );
      if (snap) {
        snap.withdrawn = true;
        snap.withdrawnReason = event.reason;
        snap.withdrawnAt = event.withdrawnAt;
      }
      break;
    }
  }
}

/**
 * 将一串事件重放为当前状态。
 *
 * 事件按 seq 顺序处理；被 conflict-resolved 事件标记为丢弃的事件
 * 不再参与状态构建，从而保证冲突解决结果持久生效。
 */
export function reduceEvents(rawEvents: ProjectEvent[]): ReducedState {
  const events = synthesizeClocks(rawEvents).sort((a, b) => a.seq - b.seq);

  const dropped = new Set<string>();
  for (const event of events) {
    if (event.type === "conflict-resolved") {
      for (const id of event.droppedEventIds) dropped.add(id);
    }
  }

  const state = createEmptyState();
  state.droppedEventIds = dropped;

  for (const event of events) {
    state.eventsById.set(event.id, event);
    if (dropped.has(event.id)) continue;
    applyEvent(state, event);
    if (event.vclock) {
      state.clock = mergeClocks(state.clock, event.vclock);
    }
  }

  return state;
}

/**
 * 计算某个快照（由 tipEventId 界定）对应的批注状态。
 *
 * 快照状态 = 所有向量时钟 <= tipEvent.vclock 的未丢弃事件重放结果。
 * 这样即使事件 seq 在跨机器导入后被重新分配，也能稳定还原快照内容。
 */
export function reduceSnapshotState(
  rawEvents: ProjectEvent[],
  tipEventId: string,
): {
  annotations: Annotation[];
  meta: ProjectMeta | null;
  playbackPositionUs: string;
} {
  const events = synthesizeClocks(rawEvents).sort((a, b) => a.seq - b.seq);
  const tip = events.find((e) => e.id === tipEventId);
  if (!tip || !tip.vclock) {
    return { annotations: [], meta: null, playbackPositionUs: "0" };
  }

  const dropped = new Set<string>();
  for (const event of events) {
    if (event.type === "conflict-resolved") {
      // 只考虑快照边界之前的冲突解决
      if (event.vclock && clockLeq(event.vclock, tip.vclock)) {
        for (const id of event.droppedEventIds) dropped.add(id);
      }
    }
  }

  const state = createEmptyState();
  for (const event of events) {
    if (dropped.has(event.id)) continue;
    if (event.vclock && clockLeq(event.vclock, tip.vclock)) {
      applyEvent(state, event);
    }
  }

  return {
    annotations: Array.from(state.annotations.values()),
    meta: state.meta,
    playbackPositionUs: state.playbackPositionUs,
  };
}

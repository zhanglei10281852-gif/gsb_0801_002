import type { Annotation, ProjectEvent, ProjectMeta } from '../types';

export interface ReducedState {
  meta: ProjectMeta | null;
  annotations: Map<string, Annotation>;
  /** 被显式删除的批注 ID 集合（用于冲突判定与重放） */
  tombstoned: Set<string>;
  playbackPositionUs: string;
  /** 已处理（已被解决冲突丢弃）的事件 ID 集合 */
  droppedEventIds: Set<string>;
}

export function createEmptyState(): ReducedState {
  return {
    meta: null,
    annotations: new Map(),
    tombstoned: new Set(),
    playbackPositionUs: '0',
    droppedEventIds: new Set(),
  };
}

/**
 * 将一串事件重放为当前状态。
 *
 * 事件按 seq 顺序处理；被 conflict-resolved 事件标记为丢弃的事件
 * 不再参与状态构建，从而保证冲突解决结果持久生效。
 */
export function reduceEvents(events: ProjectEvent[]): ReducedState {
  const state = createEmptyState();

  for (const event of events) {
    if (state.droppedEventIds.has(event.id)) continue;

    switch (event.type) {
      case 'project-created':
        state.meta = structuredClone(event.meta);
        break;

      case 'annotation-created':
        state.annotations.set(event.annotation.id, structuredClone(event.annotation));
        state.tombstoned.delete(event.annotation.id);
        break;

      case 'annotation-updated': {
        const existing = state.annotations.get(event.annotationId);
        if (!existing) break;
        const updated: Annotation = {
          ...existing,
          ...event.changes,
          tags: event.changes.tags ? [...event.changes.tags] : existing.tags,
          updatedAt: event.wallClock,
        };
        state.annotations.set(event.annotationId, updated);
        break;
      }

      case 'annotation-deleted':
        state.annotations.delete(event.annotationId);
        state.tombstoned.add(event.annotationId);
        break;

      case 'playback-moved':
        state.playbackPositionUs = event.positionUs;
        break;

      case 'project-meta-updated':
        if (state.meta) {
          state.meta = { ...state.meta, ...event.changes, updatedAt: event.wallClock };
        }
        break;

      case 'conflict-resolved':
        for (const droppedId of event.droppedEventIds) {
          state.droppedEventIds.add(droppedId);
          // 即时从当前状态移除丢弃事件产生的影响：重建到此处之前的状态
          // 为简化，直接在循环末尾整体重算。
        }
        break;
    }
  }

  // 若存在冲突解决事件，需要在丢弃集合生效后重新完整重放一次，
  // 以确保被丢弃事件的中间影响被彻底清除。
  if (state.droppedEventIds.size > 0) {
    return reduceEventsWithDrops(events, state.droppedEventIds);
  }

  return state;
}

function reduceEventsWithDrops(
  events: ProjectEvent[],
  droppedEventIds: Set<string>,
): ReducedState {
  const state = createEmptyState();
  state.droppedEventIds = new Set(droppedEventIds);

  for (const event of events) {
    if (droppedEventIds.has(event.id)) continue;
    switch (event.type) {
      case 'project-created':
        state.meta = structuredClone(event.meta);
        break;
      case 'annotation-created':
        state.annotations.set(event.annotation.id, structuredClone(event.annotation));
        state.tombstoned.delete(event.annotation.id);
        break;
      case 'annotation-updated': {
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
      case 'annotation-deleted':
        state.annotations.delete(event.annotationId);
        state.tombstoned.add(event.annotationId);
        break;
      case 'playback-moved':
        state.playbackPositionUs = event.positionUs;
        break;
      case 'project-meta-updated':
        if (state.meta) {
          state.meta = { ...state.meta, ...event.changes, updatedAt: event.wallClock };
        }
        break;
      case 'conflict-resolved':
        // drops 已在最外层集合中
        break;
    }
  }
  return state;
}

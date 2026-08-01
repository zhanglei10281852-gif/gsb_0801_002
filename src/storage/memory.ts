import type { LoadedProject, ProjectEvent, ProjectMeta } from '../types';
import { StorageAdapter } from './adapter';
import { NotFoundStorageError } from './errors';

interface MemoryState {
  projects: Map<string, ProjectMeta>;
  events: Map<string, ProjectEvent[]>;
  media: Map<string, Blob>;
}

export interface MemoryFaults {
  /** 若设置，appendEvent 将以该错误 reject（用于注入故障） */
  appendError?: Error;
  /** 若设置，putMedia 将以该错误 reject */
  putMediaError?: Error;
}

/**
 * 内存存储适配器，用于单元测试与故障注入。
 * 同样在同一“事务”内分配全局递增 seq，模拟 IndexedDB 的行为。
 */
export class MemoryStorageAdapter implements StorageAdapter {
  private state: MemoryState = {
    projects: new Map(),
    events: new Map(),
    media: new Map(),
  };

  public faults: MemoryFaults = {};

  async init(): Promise<void> {
    /* no-op */
  }

  async listProjects(): Promise<ProjectMeta[]> {
    return Array.from(this.state.projects.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
  }

  async loadProject(projectId: string): Promise<LoadedProject> {
    const meta = this.state.projects.get(projectId);
    if (!meta) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
    const events = [...(this.state.events.get(projectId) ?? [])].sort(
      (a, b) => a.seq - b.seq,
    );
    return {
      meta: structuredClone(meta),
      events: structuredClone(events),
      media: this.state.media.get(projectId) ?? null,
    };
  }

  async createProject(
    meta: ProjectMeta,
    event: ProjectEvent,
    media: Blob | null,
  ): Promise<void> {
    const eventWithSeq: ProjectEvent = { ...event, seq: 1 };
    this.state.projects.set(meta.id, structuredClone(meta));
    this.state.events.set(meta.id, [structuredClone(eventWithSeq)]);
    if (media) this.state.media.set(meta.id, media);
  }

  async appendEvent(projectId: string, event: ProjectEvent): Promise<number> {
    if (this.faults.appendError) throw this.faults.appendError;
    const list = this.state.events.get(projectId);
    if (!list) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
    const nextSeq = list.reduce((m, e) => Math.max(m, e.seq), 0) + 1;
    const stored: ProjectEvent = { ...event, seq: nextSeq };
    list.push(stored);
    const meta = this.state.projects.get(projectId);
    if (meta) {
      this.state.projects.set(projectId, { ...meta, updatedAt: Date.now() });
    }
    return nextSeq;
  }

  async putMedia(projectId: string, media: Blob): Promise<void> {
    if (this.faults.putMediaError) throw this.faults.putMediaError;
    this.state.media.set(projectId, media);
    const meta = this.state.projects.get(projectId);
    if (meta) {
      this.state.projects.set(projectId, {
        ...meta,
        mediaPersisted: true,
        updatedAt: Date.now(),
      });
    }
  }

  async updateMeta(projectId: string, changes: Partial<ProjectMeta>): Promise<void> {
    const meta = this.state.projects.get(projectId);
    if (!meta) throw new NotFoundStorageError(`项目不存在: ${projectId}`);
    this.state.projects.set(projectId, {
      ...meta,
      ...changes,
      updatedAt: Date.now(),
    });
  }

  async deleteProject(projectId: string): Promise<void> {
    this.state.projects.delete(projectId);
    this.state.events.delete(projectId);
    this.state.media.delete(projectId);
  }

  async close(): Promise<void> {
    /* no-op */
  }

  /** 测试辅助：直接读取事件（不经过事件溯源重放） */
  _peekEvents(projectId: string): ProjectEvent[] {
    return structuredClone(this.state.events.get(projectId) ?? []);
  }
}

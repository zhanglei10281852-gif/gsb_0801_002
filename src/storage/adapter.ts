import type { LoadedProject, ProjectEvent, ProjectMeta } from '../types';

/**
 * 统一存储适配器接口。
 *
 * 界面层（React 组件）**禁止**直接读写 IndexedDB，所有持久化必须经过该接口。
 * 这样可以：
 *  - 后续替换底层实现（如 OPFS、SQLite WASM）而不改 UI；
 *  - 在测试中注入内存实现或故障。
 *
 * 事件是追加写入的；适配器负责在单个原子事务内分配全局递增的 seq。
 */
export interface StorageAdapter {
  /** 初始化底层存储（建库/升级等） */
  init(): Promise<void>;

  /** 列出所有项目元信息（不含事件与媒体 Blob） */
  listProjects(): Promise<ProjectMeta[]>;

  /** 读取单个项目的全部事件与媒体 Blob */
  loadProject(projectId: string): Promise<LoadedProject>;

  /** 持久化项目创建事件与（可选的）初始媒体 Blob */
  createProject(
    meta: ProjectMeta,
    event: ProjectEvent,
    media: Blob | null,
  ): Promise<void>;

  /**
   * 原子追加一条事件，并返回分配后的 seq。
   * 实现必须在同一事务内读取当前最大 seq 并写入，避免跨窗口竞态。
   */
  appendEvent(projectId: string, event: ProjectEvent): Promise<number>;

  /** 更新项目媒体 Blob（例如首次读取元数据后写入） */
  putMedia(projectId: string, media: Blob): Promise<void>;

  /** 更新项目元信息（独立于事件流的快速写入通道，仅用于非冲突字段） */
  updateMeta(projectId: string, changes: Partial<ProjectMeta>): Promise<void>;

  /** 删除项目及其全部事件与媒体 */
  deleteProject(projectId: string): Promise<void>;

  /** 关闭连接、释放资源 */
  close(): Promise<void>;
}

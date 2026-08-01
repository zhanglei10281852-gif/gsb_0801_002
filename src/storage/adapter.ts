import type {
  ImportRecord,
  LoadedProject,
  ProjectEvent,
  ProjectMeta,
} from "../types";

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

  /**
   * 在单个事务内批量追加事件，按顺序分配连续 seq。
   * 返回分配的起始 seq（第一条新事件的 seq）。
   * 用于审阅包导入，提升大批量写入效率并保证批次原子性。
   * 若批次写入失败，整个批次都不会落盘。
   */
  appendEvents(projectId: string, events: ProjectEvent[]): Promise<number>;

  /**
   * 返回项目中已存在的事件 ID 集合，用于导入时幂等去重。
   */
  existingEventIds(projectId: string): Promise<Set<string>>;

  /** 更新项目媒体 Blob（例如首次读取元数据后写入） */
  putMedia(projectId: string, media: Blob): Promise<void>;

  /** 更新项目元信息（独立于事件流的快速写入通道，仅用于非冲突字段） */
  updateMeta(projectId: string, changes: Partial<ProjectMeta>): Promise<void>;

  /** 删除项目及其全部事件与媒体 */
  deleteProject(projectId: string): Promise<void>;

  /** 读取导入进度记录 */
  getImport(packageId: string): Promise<ImportRecord | null>;

  /** 写入（创建或更新）导入进度记录 */
  putImport(record: ImportRecord): Promise<void>;

  /** 删除导入进度记录（导入完成或取消后清理） */
  deleteImport(packageId: string): Promise<void>;

  /** 列出所有未完成（active/paused）的导入记录，用于重启后续传 */
  listPendingImports(): Promise<ImportRecord[]>;

  /** 关闭连接、释放资源 */
  close(): Promise<void>;
}

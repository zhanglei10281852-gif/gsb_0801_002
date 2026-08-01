# 本地媒体审阅台

完全在浏览器内运行的本地优先视频/音频审阅台。它不依赖远程后端、云存储或 CDN；生产构建后的静态资源可在本机通过 Vite Preview 打开。

## 固定入口

```powershell
npm install
npm test
npm run build
npm run preview
```

开发模式：

```powershell
npm run dev
```

`npm run preview` 默认监听 `127.0.0.1`，端口由 Vite 输出，通常为 `http://127.0.0.1:4173/`。

## 功能

- 选择本机视频或音频建立审阅项目。
- 项目、批注、播放位置保存在浏览器本地。
- 时间线区间批注包含作者、状态、标签、正文和微秒级开始/结束时间。
- 可按状态、标签筛选，并从批注列表跳回原片位置。
- 每次修改生成完整操作记录，界面状态由操作日志归约产生。
- 浏览器崩溃或被系统结束后，重新打开会从已提交的操作记录恢复，不会出现半条批注。
- 两个窗口同时编辑同一项目时，使用操作 DAG、Lamport 时钟和客户端标识识别并发分支；同一条批注的并发修改会进入冲突面板，展示来源窗口、时间和双方内容，由用户选择版本收敛。
- 外勤小组可导出审阅包（`.review.json`），包含项目元数据、媒体 SHA-256 指纹、完整操作记录、操作谱系和已批准快照 ID，但不包含媒体本体。
- 审阅包可校验、可重复导入：导入前显示来源、操作数量、共同祖先/本地独有/传入独有计数、与已批准快照的差异，以及新增/已存在计数；大项目导入支持暂停后继续；包损坏或空间不足时不会留下半成品；同一包重复导入保持幂等。
- 合并来自其他外勤小组的审阅包时，沿用整数微秒时间基准和稳定批注标识；若包基于旧版本制作，系统沿操作谱系识别共同祖先，作为分支合并，而不是覆盖当前项目。
- 复核负责人可把当前状态冻结为不可变审批快照；后续修改形成新修订，不回写已批准内容。支持撤回审批、在时间线上查看快照标记，并比较当前版本与已批准快照的差异。
- 响应式布局兼容桌面和窄屏。
- 明确呈现首次加载、处理中、空项目、存储空间不足、媒体权限/失效等状态。

## 数据边界

- 媒体文件不会上传到任何服务器。
- 审阅包（`.review.json`）只包含项目元数据、媒体名称/大小/SHA-256 指纹和完整操作记录，**不包含媒体本体**。交接时需通过移动硬盘等离线方式单独传输媒体文件，并在目标机器上重新选择同一份素材。
- Chromium 浏览器优先使用 File System Access API 的文件句柄：项目保存对本机文件的引用，重开时在授权后读取原文件，不复制大视频。
- 不支持文件句柄或句柄不可用时，会把所选媒体 Blob 写入 IndexedDB。大文件可能触发浏览器本地配额限制，界面会提示存储空间不足。
- 操作日志、项目索引、媒体句柄或 Blob 均保存在同源 IndexedDB 中。清理浏览器站点数据会删除项目和本地 Blob。
- 若原文件被移动、删除、改名、权限被拒绝，或浏览器清除了本地 Blob，界面会显示媒体失效/权限状态。
- 所有持久化媒体时间点均使用十进制字符串表示的整数微秒，例如 `123456789`，不在存储层使用浮点秒。
- 项目、批注和操作 ID 均由 `crypto.randomUUID()` 生成；批注 ID 分配后保持稳定，删除为逻辑墓碑，ID 不会被其他批注复用。

## 审阅包格式

审阅包是一个 JSON 文件，MIME 类型为 `application/vnd.local-media-review.package+json`，结构如下：

```json
{
  "manifest": {
    "format": "application/vnd.local-media-review.package+json",
    "version": 1,
    "packageId": "pkg_...",
    "exportedAt": "ISO-8601",
    "exporter": { "clientId": "...", "clientLabel": "..." },
    "project": { "id": "...", "name": "...", "createdAt": "...", "media": { "kind": "...", "name": "...", "type": "...", "size": 123 } },
    "mediaFingerprint": { "algorithm": "sha-256", "value": "hex..." },
    "operationCount": 42,
    "headIds": ["operation_..."],
    "operationsChecksum": "8位十六进制",
    "lineage": ["operation_..."],
    "approvedSnapshotIds": ["snapshot_..."]
  },
  "operations": [ ... ]
}
```

- `operationsChecksum` 是对排序后操作记录的 FNV-1a 校验和，导入时会重新计算并比对。
- `lineage` 是导出端全部操作 ID，用于在离线机器之间识别共同祖先；旧版 v1 包会在导入时自动补全。
- `approvedSnapshotIds` 记录导出端仍有效的审批快照，导入后继续作为比较基线。
- 导入时按操作 ID 去重，已存在的操作会被跳过，因此重复导入同一包是幂等的。
- 新操作在单个 IndexedDB 事务中批量写入；事务失败（包括配额不足）会整体回滚，不会留下半成品。
- 大项目导入可暂停；暂停后已提交的操作保留，继续时会跳过已存在的操作。
- 合并后若检测到并发批注修改，会在冲突面板中展示来源窗口和双方内容。

## 架构要点

- `src/services/storage/StorageAdapter.ts` 定义唯一持久化接口，包含 `importOperations` 批量导入方法。
- `IndexedDbStorageAdapter` 使用 IndexedDB 事务写入项目索引和操作记录；批量导入在单个事务中完成，保证原子性。
- `MemoryStorageAdapter` 与 `FaultyStorageAdapter` 用于测试、替换实现和故障注入。
- React 组件不直接访问 IndexedDB；它们通过 `ProjectRepository` 和 `useReviewStation` 使用存储适配器。
- `projectReducer.ts` 负责操作排序、DAG 祖先计算、冲突检测和状态恢复。
- `ProjectRepository.ts` 负责生成操作、维护 Lamport 时钟、提交队列、跨窗口变更重载、审批快照、版本比较、共同祖先分析，以及审阅包的导出预览和导入控制器创建。
- `reviewPackageService.ts` 负责审阅包的构建、序列化、解析、谱系补全和校验。
- `importController.ts` 提供可暂停/继续/取消的导入控制器。
- `ApprovalPanel.tsx` 和 `Timeline.tsx` 提供审批冻结、撤回、快照标记和版本差异入口。
- `media/fingerprint.ts` 使用 Web Crypto API 计算媒体 SHA-256 指纹。

## 浏览器支持范围

推荐使用最新版 Chromium 内核浏览器（Chrome、Edge、Arc 等），以获得 File System Access API、IndexedDB 大对象事务和 BroadcastChannel 的完整支持。

Firefox 和 Safari 可使用 Blob 回退模式，但受各自 IndexedDB 配额、媒体编码支持和 File System Access API 缺失影响：

- 文件句柄模式不可用，媒体会保存为本地 Blob 副本。
- 某些视频编码可能无法被浏览器原生解码。
- 隐私模式或受限存储策略可能导致刷新后数据不可用。

浏览器必须支持 ES2022、`BigInt`、`crypto.randomUUID()`、IndexedDB 和 BroadcastChannel。

## 测试

测试位于 `src/test/`，覆盖：

- `repository.test.ts`：崩溃恢复、双窗口冲突、时间精度。
- `reviewPackage.test.ts`：审阅包导出与校验、序列化后解析与幂等导入、损坏包拒绝、外勤小组合并冲突检测、存储故障回滚、重复导入幂等。
- `approval.test.ts`：审批快照冻结与不可回写、撤回审批、快照版本差异、旧版本包共同祖先分支合并、谱系与已批准快照 ID 导出。

运行：

```powershell
npm test
```

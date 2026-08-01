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
- 支持从审批快照派生脱敏外部审阅包：隐藏原始媒体、内部作者、正文和标签，仅保留时间线定位参考和可验证来源关系；外部人员可围绕同一时间线添加批注并导出反馈包，导回原项目时自动重接谱系、跳过脱敏参考，同时保持已批准快照不可变。
- 响应式布局兼容桌面和窄屏。
- 明确呈现首次加载、处理中、空项目、存储空间不足、媒体权限/失效等状态。

## 数据边界

- 媒体文件不会上传到任何服务器。
- 审阅包（`.review.json`）只包含项目元数据、媒体名称/大小/SHA-256 指纹和完整操作记录，**不包含媒体本体**。交接时需通过移动硬盘等离线方式单独传输媒体文件，并在目标机器上重新选择同一份素材。
- 脱敏外部审阅包（`packageKind: "redacted"`）进一步隐藏内部作者、标签、正文和媒体文件名，媒体引用替换为 `{ kind: "redacted", size: 0 }`；外部审阅者无需原始媒体即可围绕时间线给出意见。
- Chromium 浏览器优先使用 File System Access API 的文件句柄：项目保存对本机文件的引用，重开时在授权后读取原文件，不复制大视频。
- 不支持文件句柄或句柄不可用时，会把所选媒体 Blob 写入 IndexedDB。大文件可能触发浏览器本地配额限制，界面会提示存储空间不足。
- 操作日志、项目索引、媒体句柄或 Blob 均保存在同源 IndexedDB 中。清理浏览器站点数据会删除项目和本地 Blob。
- 若原文件被移动、删除、改名、权限被拒绝，或浏览器清除了本地 Blob，界面会显示媒体失效/权限状态。
- 所有持久化媒体时间点均使用十进制字符串表示的整数微秒，例如 `123456789`，不在存储层使用浮点秒。
- 项目、批注、操作和快照 ID 均由 `crypto.randomUUID()` 生成，前缀分别为 `project_`、`annotation_`、`operation_`、`snapshot_`；批注 ID 分配后保持稳定，删除为逻辑墓碑，ID 不会被其他批注复用。脱敏包中的参考操作使用确定性 ID（`operation_redacted_...`、`annotation_ext_...`），不会与正常 ID 冲突。

## 审阅包格式

审阅包是一个 JSON 文件，MIME 类型为 `application/vnd.local-media-review.package+json`，当前版本为 2，结构如下：

```json
{
  "manifest": {
    "format": "application/vnd.local-media-review.package+json",
    "version": 2,
    "packageId": "pkg_...",
    "exportedAt": "ISO-8601",
    "exporter": { "clientId": "...", "clientLabel": "..." },
    "project": {
      "id": "...",
      "name": "...",
      "createdAt": "...",
      "media": { "kind": "handle|blob|redacted", "name": "...", "type": "...", "size": 123 },
      "timelineDuration": "123456789",
      "redactedFrom": { "projectId": "...", "snapshotId": "...", "sourcePackageId": "..." }
    },
    "mediaFingerprint": { "algorithm": "sha-256", "value": "hex..." },
    "operationCount": 42,
    "headIds": ["operation_..."],
    "operationsChecksum": "8位十六进制",
    "lineage": ["operation_..."],
    "approvedSnapshotIds": ["snapshot_..."],
    "packageKind": "full|redacted|redacted-feedback",
    "redactedFrom": {
      "projectId": "...",
      "snapshotId": "...",
      "snapshotLabel": "...",
      "sourcePackageId": "...",
      "sourceHeadIds": ["operation_..."]
    }
  },
  "operations": [ ... ]
}
```

### 包类型

| packageKind | 用途 | 媒体 | 内部批注 | 来源信息 |
|---|---|---|---|---|
| `full`（默认） | 外勤小组之间完整交接 | 仅指纹，不含本体 | 完整保留 | lineage + approvedSnapshotIds |
| `redacted` | 从审批快照派生，发给外部协作者 | `kind: "redacted"`，无文件名/大小 | 替换为脱敏参考区间 | manifest.redactedFrom 记录来源项目、快照和 sourceHeadIds |
| `redacted-feedback` | 外部协作者导出反馈，导回原项目 | 仅指纹 | 包含外部新增批注；脱敏参考在导回时跳过 | redactedFrom.sourceHeadIds 指向审批快照的 headIds |

### 校验与合并规则

- `operationsChecksum` 是对排序后操作记录的 FNV-1a 校验和，导入时会重新计算并比对。
- `lineage` 是导出端全部操作 ID，用于在离线机器之间识别共同祖先；旧版 v1 包会在导入时自动补全。
- `approvedSnapshotIds` 记录导出端仍有效的审批快照，导入后继续作为比较基线。
- 导入时按操作 ID 去重，已存在的操作会被跳过，因此重复导入同一包是幂等的。
- 新操作在单个 IndexedDB 事务中批量写入；事务失败（包括配额不足）会整体回滚，不会留下半成品。
- 大项目导入可暂停；暂停后已提交的操作保留，继续时会跳过已存在的操作。
- 合并后若检测到并发批注修改，会在冲突面板中展示来源窗口和双方内容。

### 脱敏外部协作流程

1. 负责人在原项目中审批一个快照。
2. 在审批面板点击"导出脱敏外部包"，系统从快照状态派生：
   - 媒体引用替换为 `redacted`，不包含文件名和大小。
   - 每条内部批注转换为"脱敏参考区间"，保留 `start`/`end`/`status`/时间戳，作者替换为"已脱敏参考"，标签清空，正文替换为固定提示。
   - 每个参考区间记录 `sourceAnnotationId` 和 `sourceSnapshotId`，保留可验证的来源关系。
   - 包的 `project.create` 操作的 `parents` 设为审批快照的 `headIds`，建立谱系连接。
   - 导出前执行安全检查，若发现未脱敏的作者或正文则拒绝导出。
3. 外部人员导入脱敏包：系统创建一个无媒体的外部项目，时间线长度由 `timelineDuration` 或批注区间推断；脱敏参考区间可见但不可修改或删除。
4. 外部人员在时间线上添加自己的批注（标记为 `external: true`），然后导出反馈包（自动标记为 `redacted-feedback`）。
5. 负责人导入反馈包时：
   - 脱敏参考批注被跳过（原项目已有真实批注）。
   - 外部新增批注的父级如果指向被跳过的参考操作，自动重挂到来源快照的 `sourceHeadIds`，重新接入原项目 DAG。
   - 外部批注保留作者、正文和标签，标记为外部反馈。
   - 已批准快照的 `annotationStates` 不受影响，仍不可变。

## 全局一致性约定

以下约定贯穿四轮能力，任何新增功能必须遵守：

### 存储边界

- React 组件和 Hooks 永远不直接访问 IndexedDB；所有持久化经过 `StorageAdapter` 接口。
- `IndexedDbStorageAdapter` 和 `MemoryStorageAdapter` 实现相同语义，包括 `appendOperation`、`importOperations`、项目记录更新和 `timelineDuration` 保留。
- `FaultyStorageAdapter` 用于注入存储故障，验证回滚和无半成品保证。
- 批量导入在单个 readwrite 事务中完成；暂停或失败时调用 `transaction.abort()`。

### 时间单位

- 所有媒体时间点（批注 start/end、播放位置、快照 position、时间线时长）均使用 `MicrosecondString`——十进制字符串表示的非负整数微秒。
- 浮点数秒仅在 HTMLMediaElement 接口边界出现，由 `microsecondsFromSeconds` 和 `microsecondsToSeconds` 转换。
- 比较和运算使用 `BigInt`，避免浮点精度丢失。
- 脱敏包和反馈包中的所有定位字段同样遵守此约定。

### 标识

- `project_`、`annotation_`、`operation_`、`snapshot_` 前缀由 `createStableId` 配合 `crypto.randomUUID()` 生成。
- 批注删除为墓碑（`deleted: true`），ID 不复用。
- 脱敏参考操作使用确定性 ID（`operation_redacted_`、`annotation_ext_` 前缀），同一快照重复导出产生相同 ID，支持幂等。
- 审阅包 ID 使用 `pkg_` 前缀。

### 包格式

- 当前版本为 2；解析器同时接受 v1（自动补全 lineage）和 v2。
- 三种包类型 `full`、`redacted`、`redacted-feedback` 共享同一 manifest 结构，通过 `packageKind` 区分。
- 来源信息分两层：`manifest.project.redactedFrom` 精简记录项目/快照 ID；`manifest.redactedFrom` 完整记录 `snapshotLabel` 和 `sourceHeadIds`，用于谱系重接。
- 所有包都必须通过 `operationsChecksum` 和 `headIds` 校验。

### 恢复路径

- 崩溃恢复：重新打开项目时从存储读取全部操作，通过 `reduceOperations` 重新归约出当前状态，不存在半条批注。
- 导入失败：存储事务回滚，控制器报告失败，已存在的操作不受影响。
- 暂停后继续：重新创建控制器，已提交的操作按 ID 去重跳过。
- 重复导入：按操作 ID 幂等去重，`skipped` 计数准确反映因已存在或被规范化跳过的操作数。
- 外部反馈导回：脱敏参考被跳过，未知父级重挂到来源快照 headIds，外部批注作为分支合入原项目 DAG。
- 审批快照不可变：快照数据结构在创建时冻结，后续操作只形成新修订；快照状态归约仅使用快照操作的祖先，不包含快照自身或后续操作。

## 架构要点

- `src/services/storage/StorageAdapter.ts` 定义唯一持久化接口，包含 `importOperations` 批量导入方法。
- `IndexedDbStorageAdapter` 使用 IndexedDB 事务写入项目索引和操作记录；批量导入在单个事务中完成，保证原子性。
- `MemoryStorageAdapter` 与 `FaultyStorageAdapter` 用于测试、替换实现和故障注入。
- React 组件不直接访问 IndexedDB；它们通过 `ProjectRepository` 和 `useReviewStation` 使用存储适配器。
- `projectReducer.ts` 负责操作排序、DAG 祖先计算、冲突检测、快照归约和状态恢复。
- `ProjectRepository.ts` 负责生成操作、维护 Lamport 时钟、提交队列、跨窗口变更重载、审批快照、版本比较、共同祖先分析、脱敏包导出/反馈导回，以及审阅包的导出预览和导入控制器创建。
- `reviewPackageService.ts` 负责审阅包的构建、序列化、解析、版本兼容、谱系补全和校验。
- `externalPackageService.ts` 负责脱敏包构建、批注脱敏、安全检查、外部反馈规范化（跳过参考、重挂父级）。
- `importController.ts` 提供可暂停/继续/取消的导入控制器，统一处理幂等计数和外部包规范化。
- `ApprovalPanel.tsx` 和 `Timeline.tsx` 提供审批冻结、撤回、快照标记、版本差异和脱敏包导出入口。
- `media/fingerprint.ts` 使用 Web Crypto API 计算媒体 SHA-256 指纹。

## 浏览器支持范围

推荐使用最新版 Chromium 内核浏览器（Chrome、Edge、Arc 等），以获得 File System Access API、IndexedDB 大对象事务和 BroadcastChannel 的完整支持。

Firefox 和 Safari 可使用 Blob 回退模式，但受各自 IndexedDB 配额、媒体编码支持和 File System Access API 缺失影响：

- 文件句柄模式不可用，媒体会保存为本地 Blob 副本。
- 某些视频编码可能无法被浏览器原生解码。
- 隐私模式或受限存储策略可能导致刷新后数据不可用。

浏览器必须支持 ES2022、`BigInt`、`crypto.randomUUID()`、IndexedDB 和 BroadcastChannel。

## 测试

测试位于 `src/test/`，覆盖四轮能力的一致性：

- `repository.test.ts`：崩溃恢复、双窗口冲突、时间精度。
- `reviewPackage.test.ts`：审阅包导出与校验、序列化后解析与幂等导入、损坏包拒绝、外勤小组合并冲突检测、存储故障回滚、重复导入幂等（含 skipped 计数准确性）。
- `approval.test.ts`：审批快照冻结与不可回写、撤回审批、快照版本差异（微秒精度）、旧版本包共同祖先分支合并、谱系与已批准快照 ID 导出。
- `externalPackage.test.ts`：脱敏包不含原始作者/正文/标签/媒体名并保留可验证来源；外部反馈导回跳过脱敏参考、重接谱系、批准快照不可变；所有定位字段在导出/导入/比较中保持整数微秒字符串；脱敏参考批注不可修改/删除、外部项目不可审批；脱敏安全检查拒绝未脱敏内容。

运行：

```powershell
npm test
```

生产构建（含 TypeScript 类型检查）：

```powershell
npm run build
```

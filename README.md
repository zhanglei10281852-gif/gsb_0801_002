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
- 响应式布局兼容桌面和窄屏。
- 明确呈现首次加载、处理中、空项目、存储空间不足、媒体权限/失效等状态。

## 数据边界

- 媒体文件不会上传到任何服务器。
- Chromium 浏览器优先使用 File System Access API 的文件句柄：项目保存对本机文件的引用，重开时在授权后读取原文件，不复制大视频。
- 不支持文件句柄或句柄不可用时，会把所选媒体 Blob 写入 IndexedDB。大文件可能触发浏览器本地配额限制，界面会提示存储空间不足。
- 操作日志、项目索引、媒体句柄或 Blob 均保存在同源 IndexedDB 中。清理浏览器站点数据会删除项目和本地 Blob。
- 若原文件被移动、删除、改名、权限被拒绝，或浏览器清除了本地 Blob，界面会显示媒体失效/权限状态。
- 所有持久化媒体时间点均使用十进制字符串表示的整数微秒，例如 `123456789`，不在存储层使用浮点秒。
- 项目、批注和操作 ID 均由 `crypto.randomUUID()` 生成；批注 ID 分配后保持稳定，删除为逻辑墓碑，ID 不会被其他批注复用。

## 架构要点

- `src/services/storage/StorageAdapter.ts` 定义唯一持久化接口。
- `IndexedDbStorageAdapter` 使用 IndexedDB 事务写入项目索引和操作记录。
- `MemoryStorageAdapter` 与 `FaultyStorageAdapter` 用于测试、替换实现和故障注入。
- React 组件不直接访问 IndexedDB；它们通过 `ProjectRepository` 和 `useReviewStation` 使用存储适配器。
- `projectReducer.ts` 负责操作排序、DAG 祖先计算、冲突检测和状态恢复。
- `ProjectRepository.ts` 负责生成操作、维护 Lamport 时钟、提交队列和跨窗口变更重载。

## 浏览器支持范围

推荐使用最新版 Chromium 内核浏览器（Chrome、Edge、Arc 等），以获得 File System Access API、IndexedDB 大对象事务和 BroadcastChannel 的完整支持。

Firefox 和 Safari 可使用 Blob 回退模式，但受各自 IndexedDB 配额、媒体编码支持和 File System Access API 缺失影响：

- 文件句柄模式不可用，媒体会保存为本地 Blob 副本。
- 某些视频编码可能无法被浏览器原生解码。
- 隐私模式或受限存储策略可能导致刷新后数据不可用。

浏览器必须支持 ES2022、`BigInt`、`crypto.randomUUID()`、IndexedDB 和 BroadcastChannel。

## 测试

测试位于 `src/test/repository.test.ts`，覆盖：

- 崩溃恢复：从完整操作记录恢复项目、播放位置和批注。
- 双窗口冲突：两个客户端并发更新同一条批注时保留双方来源并可解决冲突。
- 时间精度：秒到整数微秒字符串的转换和往返。

运行：

```powershell
npm test
```

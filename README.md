# 本地媒体审阅台 (Local Media Review Desk)

一个完全运行在浏览器里、本地优先（local-first）的视频/音频审阅工作台。选择本机媒体文件即可建立审阅项目，在时间线上添加带作者、状态和标签的区间批注，按状态筛选并一键跳回原片位置。所有数据保存在浏览器本地，**不会上传任何媒体内容**。

## 核心能力

- **本机项目**：选择本地视频/音频文件创建项目，媒体 Blob 存入 IndexedDB。
- **区间批注**：以播放头位置打起点/终点，记录作者、状态（待处理/处理中/已解决/已驳回）、标签和备注。
- **时间线**：按状态着色展示区间，点击任意区间或时间轴刻度跳回原片位置。
- **筛选**：按状态、标签筛选批注并快速跳转。
- **微秒精度**：所有可持久化的媒体时间点统一用「十进制字符串表示的整数微秒」，内部用 `BigInt` 运算，杜绝浮点误差。
- **崩溃恢复**：采用事件溯源（event sourcing），每次修改都是一条原子追加的事件；浏览器被系统结束后重开，重放事件即可恢复，不会出现半条批注。
- **双窗口并发处理**：通过 `BroadcastChannel` 实时同步；当两个窗口对同一条批注并发修改且互未感知时，会弹出冲突解决面板，展示冲突来源（窗口实例、时间、动作）和每个方案的最终形态，由用户选择保留哪个版本——既不静默覆盖，也不简单采用最后写入者。
- **稳定标识**：批注与事件 ID 由 `crypto.randomUUID` 生成，一旦分配不再被另一条记录复用。
- **状态完备**：清晰呈现首次加载、处理中、空项目、存储不足、媒体失效等状态。
- **响应式**：桌面双栏布局，窄屏自动堆叠。

## 数据边界与隐私

- **不依赖任何远程后端、云存储或 CDN**。构建产物是纯静态文件，可离线运行。
- 项目元信息、事件日志、批注、播放位置、媒体 Blob 全部保存在浏览器的 IndexedDB（数据库名 `media-review-desk`）中。
- 媒体文件不会被上传到任何服务器。
- 清除浏览器站点数据会**永久删除**所有项目与批注。建议定期通过浏览器开发者工具或后续提供的导出功能备份（导出功能当前版本未提供）。
- 受浏览器本地存储配额限制，超大视频可能无法持久化媒体 Blob。此时应用会以「不持久化媒体」方式创建项目，批注仍可保存，但刷新后会进入「媒体失效」状态，需要重新选择同一本地文件来重新链接。

## 技术架构

```
src/
├── types.ts                 # 领域模型与事件类型
├── lib/
│   ├── time.ts              # 微秒字符串 <-> 秒、BigInt 运算、时间码格式化
│   └── id.ts                # 稳定 ID / 窗口实例 ID 生成
├── storage/
│   ├── adapter.ts           # StorageAdapter 统一接口（UI 不得直接访问 IndexedDB）
│   ├── idb.ts               # IndexedDB 实现（事件在单事务内原子追加并分配 seq）
│   ├── memory.ts            # 内存实现（用于测试与故障注入）
│   └── errors.ts            # 配额不足等错误类型
├── store/
│   ├── reducer.ts           # 事件重放，得到当前状态
│   ├── conflict.ts          # happened-before 并发判定与冲突分组、方案预览
│   ├── projectStore.ts      # 门面：事件追加、BroadcastChannel 同步、冲突暴露
│   └── context.tsx          # React Context + useSyncExternalStore
└── components/              # UI（播放器、时间线、批注编辑器/列表、冲突解决、状态页）
```

### 崩溃恢复原理

每次修改（创建/更新/删除批注、移动播放位置、更新元数据、解决冲突）都被建模为一条不可变 `ProjectEvent`。`IndexedDbStorageAdapter.appendEvent` 在**同一个 readwrite 事务**里读取当前最大 `seq` 并写入新记录：

- 事务原子性保证：要么整条事件落盘，要么什么都没写，不存在「半条批注」。
- `seq` 在同一项目内全局单调递增、唯一，跨窗口也安全（IDB 事务串行化）。
- 打开项目时，按 `seq` 顺序重放所有事件得到当前状态（项目元信息、批注集合、播放位置）。
- 冲突解决本身也是一条 `conflict-resolved` 事件，记录被丢弃的事件 ID；重放时跳过这些事件，因此重启后冲突不会再次出现。

### 双窗口并发原理

- 每个窗口有唯一 `instanceId`，每条事件携带 `baseSeq`（产生该事件前本窗口已知的最大 `seq`）。
- 事件 A happened-before B 当且仅当 `B.baseSeq >= A.seq`；若两个不同实例的事件互相都不 happened-before，则判定为**并发**。
- 并发事件作用于同一条批注时形成一个冲突组；不同批注的并发修改自动合并。
- 冲突面板为每个并发事件计算「若它胜出」时批注的最终形态，用户选择后写入 `conflict-resolved` 事件。
- 正常情况下 `BroadcastChannel` 会把写入即时通知其它窗口，大幅降低并发概率；但在窗口被系统结束、消息未达等情况下仍能正确检测。

## 浏览器支持范围

需要以下现代浏览器能力：

- IndexedDB（含 `getAll`、复合键、事务）
- `crypto.randomUUID`
- `BroadcastChannel`（不可用时自动降级为单窗口，冲突仍可在重开后检测）
- `BigInt`
- HTML5 `<video>` / `<audio>`
- `URL.createObjectURL`
- `File` / `Blob`

经验上可在以下浏览器的**最近两个大版本**中运行：Chrome / Edge、Firefox、Safari（桌面与 iPadOS）。不支持 IE。

> 注意：Safari 的 IndexedDB 持久化策略较积极，长时间不访问或存储空间紧张时，系统可能清理站点数据；请不要把本工具当作唯一存档。

## 本地启动

环境要求：Node.js 18+（推荐 20+）。

```bash
# 安装依赖
npm install

# 开发模式（热更新）
npm run dev

# 运行测试（Vitest）
npm test
# 或监听模式
npm run test:watch

# 生产构建（类型检查 + 打包）
npm run build

# 本地预览生产构建
npm run preview
```

开发服务器默认 http://localhost:5173 ，预览服务器默认 http://localhost:4173 。

构建产物在 `dist/` 目录，是纯静态文件，可直接用任意静态服务器托管（因为是纯前端、无后端依赖）。

## 测试覆盖

测试位于 `src/**/*.test.ts`，使用 Vitest + jsdom + 内存存储适配器：

- `src/lib/time.test.ts` — **时间精度**：微秒字符串与秒的往返不丢精度、拒绝非法格式、支持超过 `Number.MAX_SAFE_INTEGER` 的值、时间码格式化、区间包含判定。
- `src/store/crashRecovery.test.ts` — **崩溃恢复**：模拟重启后项目/批注/播放位置完整恢复；通过故障注入验证写入失败不产生半条批注；seq 单调唯一；ID 删除后不复用；冲突解决持久化后重开不再出现。
- `src/store/conflict.test.ts` — **双窗口冲突**：happened-before 判定、同批注并发修改被检测且双方版本都保留、不同批注自动合并、删除与更新并发的方案展示、解决后丢弃方不再生效、同窗口顺序事件不误判。

## 固定脚本入口

| 用途 | 命令 |
| --- | --- |
| 安装 | `npm install` |
| 测试 | `npm test` |
| 生产构建 | `npm run build` |
| 本地预览 | `npm run preview` |
| 开发 | `npm run dev` |

## 替换存储实现

所有持久化都经过 `StorageAdapter` 接口（见 [src/storage/adapter.ts](src/storage/adapter.ts)）。要换成 OPFS、SQLite WASM 或注入故障，只需实现该接口并在 [src/main.tsx](src/main.tsx) 中注入即可，UI 层无需改动。`MemoryStorageAdapter` 已展示如何实现一个可注入故障的适配器（`faults.appendError` / `faults.putMediaError`）。

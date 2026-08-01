# 现场媒体审阅台（Field Review Desk）

完全在浏览器内运行的本地优先媒体审阅工具，面向无稳定网络的拍摄现场质检团队。
选择本机视频/音频即可建立审阅项目，在时间线上添加带作者、状态、标签的区间批注，
按状态筛选并一键跳回原片位置。**媒体内容不离开本机，无任何远程后端、云存储或 CDN 依赖。**

## 快速开始

```bash
npm install        # 安装依赖
npm test           # 运行测试（Vitest）
npm run build      # 类型检查 + 生产构建（输出 dist/）
npm run preview    # 本地预览生产构建：http://localhost:4173
```

开发模式可用 `npm run dev`。

## 数据边界

- **一切数据只存本机**：项目元数据、批注、操作日志、播放位置、媒体文件本体，
  全部保存在浏览器 IndexedDB（库名 `field-review-desk`），不发生任何网络传输。
- **时间精度**：所有可持久化的媒体时间点（区间起止、时长、播放位置）一律使用
  **十进制字符串表示的整数微秒**（如 `"3600123456"`）。内部运算走 BigInt，
  仅在驱动 `<video>/<audio>` 播放与渲染刻度时转换为浮点秒。
- **批注标识**：`ann_<项目内单调序号>_<随机位>`，序号在持久化计数器的事务中分配，
  **一旦分配绝不复用**；删除只留墓碑（tombstone），不抹除记录。
- **崩溃恢复（WAL）**：每次修改 = 一条操作记录（op），分两个事务落库——
  先写 `pending` op，再应用并标记 `applied`。浏览器被系统结束后重开，
  会自动重放仍处于 `pending` 的 op；事务原子性保证不会出现「半条批注」。
- **双窗口并发**：同一项目在两个窗口编辑同一条批注时，后到者不会被静默覆盖，
  也不是「最后写入者胜」——系统生成冲突记录，完整保留双方版本，
  并标注来源窗口与操作序号；用户在冲突面板中选择保留本窗口 / 采用对方 / 编辑后合并。
  跨窗口同步走 `BroadcastChannel` 广播 + 窗口聚焦时按 op 序号补齐，最终一致。
- **播放位置**：按项目持久化（去抖 500ms），刷新或重开浏览器后恢复到上次位置。

## 架构要点

```
src/
  lib/time.ts        微秒时间（BigInt 运算、时间码格式化/解析）
  lib/types.ts       领域模型与持久化记录类型
  storage/adapter.ts 统一存储适配器接口 —— UI 层唯一入口
  storage/core.ts    WAL / 崩溃恢复 / 冲突检测，与后端无关
  storage/backend.ts 低层事务 KV 抽象
  storage/idbBackend.ts   IndexedDB 后端（唯一直接触 IDB 的文件）
  storage/memoryBackend.ts 内存后端（测试与故障注入）
  sync/tabSync.ts    BroadcastChannel 跨窗口广播
  state/session.ts   项目会话：编排适配器 + 同步 + 播放位置
  components/        React 界面（不直接读写 IndexedDB）
```

UI 层只依赖 `StorageAdapter` 接口；替换持久化实现或注入故障（如测试中
`MemoryBackend.failNextCommit` 模拟事务中途崩溃）无需改动任何界面代码。

## 界面状态覆盖

首次加载（打开本地库）、处理中（导入媒体/恢复项目）、空项目引导、
存储空间不足（配额错误 + 用量提示）、媒体失效（blob 缺失/无法解码 → 重新选择文件，批注不受影响）。

## 测试

`npm test` 覆盖：

- `tests/time.test.ts` —— 微秒精度：浮点陷阱、超 2^53 比较、时间码往返
- `tests/crashRecovery.test.ts` —— 崩溃恢复：op 落库后崩溃重放、应用事务中途崩溃回滚、恢复幂等、id 不复用
- `tests/conflict.test.ts` —— 双窗口冲突：编辑 vs 编辑、删除 vs 编辑、合并处理、双方收敛
- `tests/idbAdapter.test.ts` —— 真实 IndexedDB（fake-indexeddb）上的持久化与崩溃重放

## 浏览器支持

- Chrome / Edge ≥ 92，Firefox ≥ 103，Safari ≥ 15.4（需 IndexedDB、`BroadcastChannel`、BigInt、`structuredClone`）
- 不支持 `BroadcastChannel` 的环境退化为「聚焦时补齐」，功能可用但跨窗口实时性下降
- 隐私/无痕模式下 IndexedDB 配额可能受限，应用会明确提示存储不足
- 存储配额由浏览器决定（通常为磁盘的一定比例），媒体文件较大时请留意；
  删除项目会同时释放其媒体数据

## 已知边界

- 项目重命名等轻量元数据修改不做冲突处理（按 op 序号收敛到同一值）；批注级并发一律显式冲突
- 冲突按批注聚合：同一条批注连续并发冲突时，面板展示最新一对版本
- 媒体文件以 Blob 存于 IndexedDB，受浏览器单库配额限制；超大文件建议分段验收

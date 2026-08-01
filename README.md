# 本地媒体审阅台 · Local Media Review Station

一个**完全在浏览器内运行、本地优先（local-first）**的媒体审阅台，面向在无稳定网络的
拍摄现场工作的视频质检团队。用户选择本机的视频/音频文件，建立审阅项目，在时间线上添加
带作者、状态、标签的**区间批注**，按状态筛选并一键跳回原片位置。媒体内容**永不上传**；
刷新页面、关闭浏览器再打开后，项目、播放位置与批注都会恢复。

---

## 快速开始（固定入口）

```bash
npm install     # 安装依赖
npm test        # 运行测试（崩溃恢复 / 双窗口冲突 / 时间精度）
npm run build   # 类型检查 + 生产构建，产物在 dist/
npm run preview # 本地预览生产构建（http://localhost:4173）
```

开发调试：

```bash
npm run dev     # 启动开发服务器（http://localhost:5173）
```

> 运行时**不依赖任何远程后端、云存储或 CDN**。所有依赖在安装时进入 `node_modules`，
> 构建产物是纯静态文件，可用任意静态服务器（或 `npm run preview`）离线打开。

---

## 数据边界（Data Boundary）

- **媒体字节永不离开本机。** 选中的文件通过 `URL.createObjectURL` 播放，其字节以 `Blob`
  形式存入浏览器的 **IndexedDB**。没有任何网络上传、遥测或第三方请求。
- **持久化范围：** 项目元数据、操作日志（批注/播放位置等所有可持久化改动）、媒体字节，
  全部保存在当前浏览器 origin 的 IndexedDB 中。清除浏览器数据会一并清除它们。
- **可持久化的媒体时间点**一律表示为**十进制字符串的整数微秒**（如 `"1500000"` 表示 1.5 秒）。
  运算使用 `BigInt`，字符串 ↔ 值的往返完全无损，绝不受 float64 抖动影响。
- **界面层从不直接读写 IndexedDB。** 所有持久化都经过统一的 `StorageAdapter` 适配器
  （见下），便于替换实现与注入故障。

---

## 关键设计（如何满足现场事故要求）

### 1. 每次修改 = 一条可恢复的操作记录（事件溯源）

应用状态不是直接写库的，而是由一份**只追加的操作日志（op log）**回放（reduce）得到。
每一次用户改动（建项目、挂媒体、移动播放头、增/改/删批注、解决冲突）都表达为**单条
Operation**，通过一次原子的 IndexedDB 事务落盘。

- **崩溃恢复：** 一次批注改动 == 一次原子写入。浏览器被系统结束时，日志里要么完整多出
  一条 op，要么完全没有——**永远不会出现"半条批注"**。重开时回放已提交的 op 即可恢复。
  （测试：`tests/crash-recovery.test.ts`）

### 2. 稳定且永不复用的批注标识

批注 id 由 `IdAllocator` 分配，形如 `${窗口id}-${自增计数}`。窗口 id 在启动时用
`crypto.randomUUID()` 生成，因此两个窗口可并行铸造 id 而不冲突；计数只增不减，删除的
批注会在日志中留下墓碑（tombstone），回放时**绝不会把旧 id 分配给另一条记录**。
（测试：`tests/crash-recovery.test.ts > does not resurrect or reuse a deleted annotation id`）

### 3. 双窗口并发：既不静默覆盖，也不简单"最后写入者赢"

每条批注带一个单调递增的 `rev`。更新/删除 op 会记录作者**编辑时看到的 `baseRev`**。
回放时若发现该批注的当前 `rev` 已不等于 `baseRev`，说明另一个窗口先改了：

- 落败的 op **不会被应用**（不静默覆盖、不 last-writer-wins）；
- 系统产出一条 **Conflict**，清楚呈现冲突**来自哪里**：胜出方/落败方各自的作者、来源窗口、
  版本号、以及落败方想做的改动；
- 用户可在界面上选择「保留当前」或「应用我的修改」来显式完成处理，处理结果本身也是一条
  持久的 op。

窗口间通过 `BroadcastChannel` 互相通知"有新 op"，但**真相始终是持久化的日志**，而非消息
本身——即使通知丢失，重开也能从日志完整恢复并检出冲突。回放使用确定性的全序
（`seq → ts → origin → opId`），保证任意合并顺序下两个窗口 reduce 出**逐字节一致**的状态。
（测试：`tests/conflict.test.ts`）

---

## 存储适配器（可替换 / 可注入故障）

```
src/storage/
  StorageAdapter.ts        # 接口契约（UI 只依赖它）
  IndexedDbAdapter.ts      # 生产实现：IndexedDB，appendOp 单事务原子提交
  MemoryAdapter.ts         # 内存实现：测试与降级用
  FaultyStorageAdapter.ts  # 故障注入包装：模拟配额超限 / 崩溃写入
  index.ts                 # createDefaultAdapter()：优先 IndexedDB，不可用则降级内存
```

- `appendOp` 保证原子：要么完整提交一条 op，要么抛 `StorageError`，日志保持不变。
- `StorageError.code` 区分可恢复情形：`quota-exceeded`（存储不足）、`unavailable`
  （不支持）、`not-found`、`corrupt`。UI 据此呈现对应状态。

---

## 界面状态

界面兼顾桌面双栏操作与窄屏（≤860px）纵向堆叠查看，并显式呈现以下状态：

| 状态 | 触发 |
| --- | --- |
| 首次加载 | 启动时从本地恢复项目 |
| 处理中 | 有持久化写入或媒体解码进行中 |
| 空项目 | 尚未创建/打开项目，或项目内无批注 |
| 存储不足 | 写入命中配额（`quota-exceeded`），已提交内容不丢失 |
| 媒体失效 | 找不到原始媒体字节，或文件大小/修改时间已变化；批注与状态仍保留 |

---

## 浏览器支持范围

依赖以下标准 Web 能力（无 polyfill）：

- **IndexedDB** —— 持久化项目、操作日志与媒体字节。
- **Blob / URL.createObjectURL** —— 本地播放媒体，不上传。
- **BigInt** —— 无损的微秒整数运算。
- **BroadcastChannel** —— 跨窗口通知（缺失时自动降级为纯持久化同步，功能不受影响，
  仅需手动刷新对端窗口）。
- **crypto.randomUUID / getRandomValues** —— 稳定唯一 id（含回退实现）。

目标浏览器：**近两年内的 Chrome / Edge / Firefox / Safari 桌面版及移动版**
（Chrome/Edge 92+、Firefox 90+、Safari 15.4+）。若 IndexedDB 不可用，应用仍可在
"仅当前会话（不持久化）"模式下运行，顶栏会明确标注。

---

## 测试覆盖

```
tests/micros.test.ts          # 时间精度：十进制字符串整数微秒的无损往返、超 float 安全范围、
                              #           数值比较（非字典序）、时钟格式化
tests/crash-recovery.test.ts  # 崩溃恢复：重开无"半条批注"、故障写入不留幽灵记录、id 不复用
tests/conflict.test.ts        # 双窗口冲突：不静默覆盖 / 不 LWW、冲突可解决且持久、
                              #           不同批注并发不误报、合并顺序无关的确定性
```

运行 `npm test`（或 `npm run test:coverage` 查看覆盖率）。

---

## 目录结构

```
src/
  core/
    micros.ts     # 微秒时间域：解析/格式化/比较/运算（BigInt，无损）
    model.ts      # 物化读模型：Project / Annotation / MediaRef
    oplog.ts      # 写模型：Operation 定义 + 确定性全序比较
    ids.ts        # 稳定、永不复用的 id 分配
    reducer.ts    # 纯回放：op 日志 → 项目状态 + 冲突（冲突检测引擎）
    session.ts    # 编排层：分配 seq、原子落盘、再回放、跨窗口通知（UI 唯一写入 API）
    channel.ts    # BroadcastChannel 跨窗口通道（含 Null 降级）
  storage/        # 存储适配器层（见上）
  stores/
    reviewStore.ts# Pinia：UI 与 core 的唯一桥梁，驱动生命周期状态
  components/
    Timeline.vue          # 时间线区间与播放头
    AnnotationEditor.vue  # 批注新建/编辑对话框
    ConflictPanel.vue     # 冲突呈现与处理
    StateView.vue         # 首次加载/处理中/空/存储不足/媒体失效占位
  App.vue         # 应用外壳：播放器 + 时间线 + 筛选 + 批注列表 + 项目选择
  main.ts
```

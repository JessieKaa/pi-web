# pi-web Web UI 性能评估报告（CPU / 内存）

> 范围：`http://127.0.0.1:30141/` 生产构建页面的运行时开销
> 方法：Chrome DevTools Protocol trace + CPU profile + heap snapshot + 代码求证 + 三轮对抗性审查
> 状态：测量已完成，结论已按证据分级；未做任何仓库代码修改
> 复现脚本：`docs/perf/`

---

## 0. 摘要

浏览器侧整体健康：空闲满 60fps、零 longtask、强制 GC 后堆约 12 MB。真正的问题集中在**两个首屏 eager chunk 图**、**初始 transcript 提交**，以及**服务端"每次选中会话必建一个 AgentSession"**。

| 项 | 结论 | 置信度 |
|---|---|---|
| 首屏 eager chunk 图（markdown 328KB + katex 259KB + esm 611KB） | `esm` 的 135.2ms `evaluateModule` 已坐实，作用域是 **TBT/INP，不是 LCP** | 高 |
| 初始 transcript 提交 `ne` 106.4ms | **LCP render delay 的真正主体**，其中 27.8ms 由 `scrollIntoView` 同步强制 Layout | 高 |
| 流式每帧 React commit | `(program)` 718ms（58% busy）是最大桶；delta 与滚动 rAF 合并**均已存在** | 中 |
| 每次选中会话无条件 bootstrap 一个服务端 AgentSession | 与视口宽度、面板状态都无关；本实例 `PI_WEB_IDLE_TIMEOUT_MS=0`，**永不回收**。后续已加 `PI_WEB_MAX_IDLE_SESSIONS`（默认 8）的 LRU 上限，见 AGENTS.md | 高（机制）/ 中（单会话量级） |
| `__piSessionListCache` 是假缓存 | 只声明与 invalidate，**全仓库无读取点**；每次轮询跑目录 walk + SQLite 全表 + 每 cwd `resolveProject()` | 高 |
| 浏览器内存 20–30MB | 该数字是**未 GC**读数；强制 GC 后为 11.7–25.6 MB | 高 |
| "无内存泄漏" | 单张快照只能证明"此刻不大"，不能证明无泄漏 | **低** |

---

## 1. 目标与方法

### 1.1 目标

回答三个问题：

1. 这个页面本身的 CPU / 内存开销是多少？
2. 有哪些可优化点，优先级如何？
3. 这些结论的证据强度如何？

### 1.2 工具链

| 环节 | 手段 |
|---|---|
| trace 采集 | MCP `chrome-devtools`（`performance_start_trace` / `performance_stop_trace`） |
| CPU profile 重建 | 解析 trace 的 `ProfileChunk`（按 pid 聚合）+ `timeDeltas` 累加；脚本 `perf/analyze-trace.mjs` |
| 逐秒 CPU 时间线 | `perf/timeline.mjs` |
| 强制 Layout 定位 | `perf/forced-reflow.mjs`（读 `Layout` 的 `args.beginData.stackTrace`） |
| 模块 compile/eval 定位 | `perf/load2.mjs` |
| 统一时间轴（LCP 定序） | `perf/lcp-timeline.mjs` |
| 堆分析 | `HeapProfiler` 快照 + `perf/heap-analyze.mjs`（浅层统计）+ `perf/heap-inspect.mjs`（retainer/referent） |
| 干净复测 | 独立 Chrome + 自带 CDP 客户端 `perf/cdp-remeasure.mjs`、`perf/cdp-s9.mjs`、`perf/cdp-requests.mjs` |
| 代码求证 | `rg` / `sed` 直读源码与构建产物 |

### 1.3 指标口径（重要）

这三条口径必须先说清，否则数字会被误读：

1. **`busy ms/s` 与 `%` 只统计 renderer 主线程（`CrRendererMain`，V8 isolate）。** 不含 renderer Compositor 线程、`ThreadPoolForegroundWorker`、GPU 进程、Browser 进程。
2. **`(program)` 不是"原生浏览器工作"。** 它是 V8 中无法归属到 JS frame 的采样（runtime / IC / 编译 / 去优化）。真正的 Blink 渲染是独立的 `Layout` / `UpdateLayoutTree` / `Paint` / `PrePaint` 事件；命名 native frame（`scrollIntoView`、`set nodeValue`、`appendChild`）反而被算进"JS scripting"桶里。因此 `(program)` 占比对"该修什么"解释力有限。
3. **`performance.memory.usedJSHeapSize` 含未回收垃圾且被量化。** 它不能用来证明"无泄漏"。判断泄漏必须在时间序列上夹住操作，并用 `HeapProfiler.collectGarbage` + 两次快照按构造器/retainer 做差分。

### 1.4 场景清单

| 场景 | 定义 |
|---|---|
| idle | 会话已打开，不动 |
| load | `Page.navigate` 到 `?session=<heavy>`，等 settle |
| paging | 在滚动容器上派发 `WheelEvent` intent + `scrollTop=0`，循环直到高度稳定 |
| stream | 订阅一个**正在运行**的会话，录制真实 token 流期间的主线程活动 |

---

## 2. 测量环境

| 项 | 值 |
|---|---|
| 页面服务 | `~/.local/share/pi-web/server/index.mjs`（pid 1355204），Node v25.1.0，生产构建 |
| Chrome | 149.0.7827.114（Linux Mint 22.3, X11） |
| 视口 | 1600×1000 → 命中 `min-width:1280px` 宽屏分支（`hooks/useIsMobile.ts:6`） |
| CPU 节流 | 无（1x） |
| 数据规模 | `~/.pi/agent/sessions` 下 214 个 jsonl，单文件 1KB–19.43MB，合计 321MB |
| 服务端启动 env | **`PI_WEB_IDLE_TIMEOUT_MS=0`**（见 §6.2，这是关键前提） |
| 调试端口 | 9222 = MCP 接入的 Chrome；9223 = 独立 Chrome（无 MCP、无截屏） |

MCP 的 Chrome 通过手写 `~/.config/google-chrome/DevToolsActivePort`（内容为 `9222` + `/devtools/browser/<id>`）接入，因为 MCP 以 `--autoConnect` 启动且只在该默认路径查找端口文件。

---

## 3. 第一轮测量结果

### 3.1 空闲与内存

| 指标 | 值 |
|---|---|
| 6s idle | 60fps，longtask 0，frame p99 17.4ms，堆 10.5→10.6MB（Δ0.12MB） |
| 30s idle 请求 | 20 次，**全部**是 `/api/agent/<id>/subagents`（≈40 次/分钟） |
| 30s idle | 60fps，longtask 0，frame p99 17.5ms，堆 Δ+0.03MB |

会话切换（真实点击 A/B 各 3 轮）堆地板稳定，无单调增长：

```
A: 21.93 → 19.23 → 19.38 MB   (DOM 1189)
B: 25.50 → 22.35 → 22.48 MB   (DOM 1884)
```

### 3.2 堆快照（2903 DOM 节点）

总计 shallow **19.93 MB**，309,301 nodes / 1,559,087 edges。

| 类型 | 大小 | 对象数 |
|---|---|---|
| native | 8.28 MB | 80,417 |
| code | 5.29 MB | 53,679 |
| object | 2.54 MB | 68,611 |
| string | 1.44 MB | 43,123 |
| array | 0.99 MB | 11,641 |
| object shape | 0.88 MB | 18,878 |
| closure | 0.33 MB | 11,949 |

Top 构造器：`ExternalStringData` 3.67MB/1073、`InstructionStream` 2.53MB/1624、`InternalNode` 2.30MB/28031、`Object` 1.17MB/44673、`_i`（**React Fiber**）1.11MB/11210。

其他事实：

- 匹配 `/Detached/` 的节点仅 **11 个（≈0MB）** → 当前快照无游离 DOM
- `CSSStyleDeclaration` 1,043 个 / **0.07 MB**（内联 style）
- `CSSStyleRule` 2,251 / 0.155MB + `StylePropertyMap` 2,251 / 0.086MB —— 这些是**样式表规则**，不是内联 style
- DOM 原生节点 2,317 + Text 2,378；Fiber/DOM ≈ 3.9（React 固有模型：组件 fiber + `alternate`，不代表异常）

### 3.3 三条 trace（MCP 会话录制）

| trace | wall | busy | util | JS scripting | `(program)` | GC | Screenshot 事件 | 非 renderer 进程 X 总时长 |
|---|---|---|---|---|---|---|---|---|
| load | 5057ms | 618.8ms | 12.2% | 414.3ms 67% | 192.1ms 31% | 12.3ms 2% | 301 | 891ms |
| stream | 24175ms | 1236.8ms | 5.1% | 486.0ms 39.3% | 718.1ms 58.1% | 32.6ms 2.6% | 1450 | **8029ms** |
| scroll | 15441ms | 475.9ms | 3.1% | 262.5ms 55.2% | 174.3ms 36.6% | 39.1ms 8.2% | 941 | 2950ms |

load 场景：LCP 363ms（TTFB 8ms + render delay 355ms），CLS 0.03，解码载荷 2.18MB / 传输 530KB。

stream 逐秒（`perf/timeline.mjs`）：

```
sec 0–3   流式文本    105.5 / 80.0 / 250.2 / 103.5 ms/s   (峰值 20.0%)
sec 4–21  工具运行中   6.7–32.7 ms/s                        (1–3%)
sec 22–24 流式+工具结果 64.8 / 265.9 / 32.1 ms/s             (峰值 21.0%)
```

### 3.4 服务端

- `/subagents` 延迟 5–14ms，返回 112B
- `/api/sessions` 延迟 11–14ms，返回 **158,607 B**
- 依次打开 8 个会话后 RSS 346.2 → 416.4MB（+70MB）

---

## 4. 对抗性审查

用 3 个并行 subagent（`ccswitch/claude-opus-4-8`，thinking `max`）分别审查 CPU 清单、内存清单、测量方法本身。审查结论随后被 §5 的补测逐条证伪或证实。

### 4.1 CPU 审查

| 原判断 | 裁决 | 依据 |
|---|---|---|
| esm chunk = 语法高亮 + remark/hast 宿主 | **部分错** | esm 是 `react-syntax-highlighter` full Prism（`dist/esm/prism.js:3` → `refractor/all`）；remark/hast 在 `markdown-MZp5JT3T.js` |
| 135ms `evaluateModule` 归因 esm | **成立但原证据链空白** | 需 `compileModule → evaluateModule` 时序坐实（§5.5） |
| esm 落在 LCP render delay 355ms 里 | **错** | §5.5：帧提交 nav+337.6，esm eval nav+347.4 才开始 |
| `ne` 是热点函数 | **错** | `ne` 是 React Scheduler work loop；真实来源是 `useAgentSession.ts:494-499` 的 `scrollToBottom→scrollIntoView` |
| rAF 能消除 27.8ms Layout | **错** | 该 Layout 是大 commit 本身应付的成本，挪到 rAF 只是换位置 |
| 每 delta 触发一次 `scrollIntoView` | **已过时** | `lib/text-delta-batcher.ts` + `useAgentSession.ts:406-412`、`:1433-1441` 已做 rAF 合并 |
| `up 68ms` | **伪迹** | §5.6：内部是 `CpuProfiler::StartProfiling` 67.73ms |
| 峰值 25% 单核 | **错** | 实际 20%/21%（250.2/265.9 ms/s） |

### 4.2 内存审查

| 原判断 | 裁决 | 依据 |
|---|---|---|
| 宽屏轮询 → 建 wrapper → 8–9MB/会话 | **机制方向对，门控与量级都错** | §5.4：bootstrap **与宽度无关**；量级是 ~1MB（空）/ ~4MB（大会话） |
| "10 分钟后回收" | **错** | 轮询不重置 idle；且本实例 `PI_WEB_IDLE_TIMEOUT_MS=0` → **永不回收**（§6.2） |
| 当前查看的会话被 lease 钉住 | **成立** | `lib/agent-event-stream.ts:121` active 模式设 lease，`:157` 心跳续期 |
| `SessionManager.open` 全量解析 JSONL | **成立** | SDK `session-manager.js:1236 → :679 → :684`，`getEntries()` 返回全部条目 |
| MEM-2 窗口单调增长 | **成立但定性错** | 是 DOM/性能项；`buildChatRenderPlan` 与 `visibleCount` 无关，边际内存仅 ~1–2MB |
| MEM-3 Fiber + 内联 style 进 top3 | **不成立** | 相关量约 1.2MB，与 70MB 差两个数量级；`CSSStyleRule` 不是内联 style |
| 补漏：`__piSessionListCache` 是假缓存 | **成立** | §5.7 |

### 4.3 方法学审查

- **S1（致命）** scroll trace 没加载历史 —— 见 §5.2，确认
- **S2（致命）** 全程 60fps 截屏污染绝对量 —— 见 §5.3，确认存在但影响面需修正
- **S3** `(program)` ≠ 原生；报表 `byFile` 正则 `\[(.*):\d+\]$` 不匹配 `:undefined`，把 program 与 GC 一起归进 `(native)` —— 确认。修正前后对比（stream trace）：`(native) 907.5ms` → `(vm) 156.7ms`（program 718.1ms 与 GC 32.6ms 已独立列出）。已在 `docs/perf/analyze-trace.mjs` 修正为显式排除伪 frame
- **S4** "0.25 核"只是 renderer 主线程 —— 确认，已在 §1.3 声明口径
- **S5** passive/active 两条 SSE 是切换而非并存（`lib/agent-event-connection.ts` 的 `open()` 先 `discard(this.current)`）—— 确认
- **S6** 单次采样、峰值是 1–2 秒瞬态 —— 确认
- **S7/S8** 无强制 GC、只有 shallow size，不能下"谁是大头/有无泄漏" —— 确认
- **S9** 单次 RSS 差推 8–9MB/会话 —— 确认因果弱；**但其中"轮询与屏幕宽度无关"这条子论断是错的**（§5.4）

---

## 5. 补测与修正

### 5.1 干净复测环境

独立启动 Chrome（端口 9223，独立 profile），用自带 CDP 客户端（Node 22 内建 `WebSocket`）直接驱动，绕开 MCP 的 screencast。

### 5.2 S1 修正：真实滚轮驱动翻页

代码事实：`contributions` 的 intent 监听（`components/ChatWindow.tsx:692-710`）只认 `wheel` / `touchmove` / `pointerdown(target===container)` / `keydown`，且**没有 `isTrusted` 检查**，所以合成 `WheelEvent` 即可合法驱动 sentinel 状态机。原先只发 `dispatchEvent(new Event('scroll'))` 无法通过 absorbing 窗口。

补测结果（`perf/cdp-requests.mjs`，25 步真实滚轮）：

```
翻页阶段请求：/subagents ×9, /context ×1, icons ×2
scrollHeight: 4571 → 4550（不增长）
```

**结论：原 scroll trace 测的是静态列表滚动，不是历史加载。**

进一步修正：所谓"历史加载"实际是**本地窗口扩张**——初始 `limit=80` 已把 transcript 取全，`scrollHeight 833 → 14724` 来自 `growVisibleCount` 渲染**已加载**数据，不是 API 翻页（`loadOlderHistory` 走 `/api/sessions/<id>/context?before=<entryId>`，`hooks/useAgentSession.ts:708-724`）。

### 5.3 S2 修正：截屏污染的量化

同一场景在 9222（MCP 挂载，但我用自己的 CDP 会话）与 9223（干净）对比：

| | run0 | run1 | run2 | Screenshot |
|---|---|---|---|---|
| 9222（我自己的会话） | 15.7% | 14.2% | 12.7% | **0** |
| 9223（独立 Chrome） | 13.9% | 10.3% | 10.1% | **0** |
| MCP 工具录制的 trace | — | — | — | 735 / 301 / 1450 / 941 |

`Screenshot` 事件绑在 **MCP 自己的 CDP 会话**上（`Page.startScreencast`），不在页面上；60fps 持续产生，12.3s 空闲就产生 735 个。

**修正后的判断：** 截屏的额外开销几乎全在 Browser 进程（非 renderer X 总时长 891ms / 8029ms / 2950ms），而原先报告的数字本来就只统计 renderer 主线程——**主线程 busy 差值只有 ~2–3pp，落在 run 间方差内**。因此 S2 成立但影响面被夸大；真正让一个场景作废的是 S1。

### 5.4 服务端 A/B：宽度闸门与文件大小分组

**宽度闸门**（`perf/cdp-width.mjs`）：

```
1000px (wide=false): 12s 内 /subagents = 1 次
1600px (wide=true):  12s 内 /subagents = 9 次
```

原因在 `hooks/useSubagentTree.ts` 的 effect：

```js
if (!rootId) return;
void refresh();                       // ← 在 pollEligible 判断之前，无条件执行
if (!pollEligible) return;
const timer = setInterval(() => { void refresh(); }, SUBAGENT_POLL_INTERVAL_MS);
```

**结论（修正两处判断）：**

- **创建 wrapper：与宽度、面板状态都无关。** 每次选中会话必发一次 `/subagents` → `startRpcSession()`。
- **重复轮询：由宽度门控。** `AppShell.tsx:788` 用 `isWideDesktop` 强开 `treeOpen`（1 vs 9 次）。

**文件大小分组**（`perf/cdp-s9.mjs`）：

| 分组 | 文件总量 | 轮询 | ΔRSS |
|---|---|---|---|
| 4 个空会话 | 0 MB | ON | **+4.2 MB**（≈1 MB/会话） |
| 4 个大会话 | 62.35 MB | ON | **+15.8 MB**（≈4 MB/会话） |

空会话 ~1MB 是 wrapper 运行态底噪；大会话按文件大小增加但次线性。**原"8–9MB/会话"是把噪声 70MB 差值除以 8 得出，不成立。**

### 5.5 关键时间线：LCP vs esm eval

统一时间轴（`perf/lcp-timeline.mjs`，相对 `navigationStart`）：

```
nav+  26.3ms  Layout 11.7ms dirty=132
nav+  53.3ms  v8.evaluateModule   3.5ms
nav+  63.3ms  LCP candidate  size=2210
nav+  90.4ms  v8.evaluateModule  11.6ms
nav+ 149.1ms  Layout 5.2ms     nav+173.2ms  Layout 11.9ms dirty=528
nav+ 210.9ms  RunTask 107.0ms  └ FunctionCall ne 106.4ms     ← 初始 transcript 提交
nav+ 213.3ms  LCP candidate  size=2550
nav+ 272.0ms  Layout 27.8ms dirty=772                        ← ne 内部，scrollIntoView 同步强制
nav+ 337.6ms  BeginCommitCompositorFrame                     ← 承载最终 LCP 的帧提交
nav+ 340.4ms  RunTask 142.6ms
nav+ 347.4ms  └ v8.evaluateModule 135.2ms                     ← esm chunk eval
nav+ 363.3ms  AnimationFrame::Presentation
nav+ 363.3ms  LCP candidate  size=45262  node=215             ← 最终 LCP
nav+ 483.7ms  BeginCommitCompositorFrame
```

三点定序证据：

1. 承载 LCP 的帧在 **nav+337.6ms** 提交，esm eval 在 **nav+347.4ms** 才开始；之后主线程被阻塞到 482.6ms，但没有推迟 363.3ms 的 presentation。
2. `AnimationFrame::Presentation`（363.3ms）与最终 LCP candidate（363.3ms）**同一时刻**，闭环成立。
3. 因此 **esm 的 135.2ms 落在 LCP 之后，属于 TBT/INP**。原判断"esm 是 LCP render delay 主体"**错误**。

那 355ms render delay 的实际构成：~211ms 初始 chunk 加载/解析/eval + **`ne` 106.4ms 提交**（含 27.8ms 强制 Layout）+ ~45ms 提交/呈现延迟。

### 5.6 `up 68ms` 是 profiler 伪迹

```
FunctionCall :: up  t+251.1ms  dur=67.87ms  [index-Bw4N8RjH.js]
     嵌套    67.81ms  V8.StackGuard
     嵌套    67.80ms  V8.HandleInterrupts
     嵌套    67.80ms  V8.InvokeApiInterruptCallbacks
     嵌套    67.73ms  CpuProfiler::StartProfiling
CpuProfiler::StartProfiling 事件数=1
```

trace 开始采样的开销被记到当时正在执行的 JS frame 上。**该证据必须删除。**

### 5.7 代码求证汇总

| 断言 | 核实 |
|---|---|
| `startRootWrapper()` 无条件建 wrapper | `app/api/agent/[id]/subagents/route.ts:59-66`，`!existing?.isAlive()` 即 `startRpcSession()` |
| `__piSessionListCache` 只声明不读 | `lib/session-reader.ts:537` 声明，`:543` 仅 invalidate；全仓库无读取点。而 `route.ts:45-47` 注释宣称 30s TTL |
| 每次轮询全目录扫描 | `listAllSessions` 的 `__piSessionListPromise` 在 `.finally()` 清空 → 仅去重并发，无跨调用 TTL；每次走 `collectTopLevelJsonl()` 的 `readdirSync` + `SELECT * FROM files` + 每个唯一 cwd 的 `resolveProject()` |
| 轮询不重置 idle | `resetIdleTimer` 只在 `rpc-manager.ts:275/280/380/617/659/1032` 调用，轮询路径不在其中 |
| idle 定时器自我续期 | `rpc-manager.ts:544-551`：`hasActiveSessionLease()` / `isRunning()` 会重排定时器 |
| `transcriptEntryCache` 上限 | `:1051-1052` limit=2 / 16MB；`:1045` `WINDOW_ENTRY_CACHE_LIMIT=4` |
| esm = full Prism | 420 个 `L.register(`，导出 `{Qa as Prism, E as t}`；`dist/esm/prism-light.js` 可用作替代 |
| `MermaidBlock` 已 lazy 但取满量 | `components/MermaidBlock.tsx:20-22` lazy import 主 barrel → 解析到 full `prism.js` |
| `FileViewer` 静态 import Prism | `components/FileViewer.tsx:5-13`，含两个静态 `dist/cjs/styles/prism` |
| `lib/markdown.ts` 静态拉 katex | `:2` `import rehypeKatex from "rehype-katex"`；katex CSS 是动态的（`:4-6`），JS 是静态的 |
| `plan.items` 与 `visibleCount` 无关 | `buildChatRenderPlan` 遍历全部 messages；`ChatWindow.tsx:596-601` useMemo 缓存 |
| `requestedVisibleCount` 无回收路径 | 写入点仅 `ChatWindow.tsx:589/642/647/657/806-808`；`:657` 只在 `sessionKey` 变化重置 |

### 5.8 首屏请求与重复拉取

8s 加载窗口内的关键请求：

```
6  /api/agent/<id>/subagents
2  /api/sessions            (158,607 B each)
2  /api/projects
2  /api/models
2  /api/worktrees
1  /assets/markdown-MZp5JT3T.js      (nav+11.9ms, High)
1  /assets/katex-DhON-x74.js         (nav+69.0ms)
1  /assets/katex-DEcVZfaU.css        (nav+97.1ms)
1  /assets/esm-C2hBnzYj.js           (nav+257.6ms)
```

修正：`/api/sessions` 是 **2 次**（原报告称 3 次）。`/api/worktrees` 也出现连续 2 次同 URL。

强制 GC 后浏览器堆：独立 Chrome **11.68 MB**，MCP 浏览器 25.57 MB。

---

## 6. 最终结论

### 6.1 前置说明

- 所有百分比仅指 **renderer 主线程**。
- `CI` = 置信度；高 = 有直接证据 + 代码坐实；中 = 证据方向一致但样本少或有口径限制；低 = 不足以支撑结论。

### 6.2 关键配置前提

正在运行的服务端（pid 1355204）启动 env：

```
PI_WEB_IDLE_TIMEOUT_MS=0
```

`lib/rpc-manager.ts:131` 返回 0，`resetIdleTimer` 在 `SESSION_IDLE_TIMEOUT_MS === 0` 时**直接 return** → **该实例上 idle 回收完全禁用，wrapper 永不释放**。这解释了 RSS 基线在本次测量过程中从 346.2 → 533.8 MB 的单向漂移。默认值（未设该 env 时）是 10 分钟。

无论哪种配置，**轮询都不会重置 idle 定时器**，所以默认配置下的稳态是"10 分钟 churn 一次"，而不是"10 分钟释放"。

### 6.3 CPU top 3

**CPU-1｜首屏 eager chunk 图** — CI 高

- `markdown-MZp5JT3T.js` 328KB：由 `routes-DR9m2gU5.js` **静态**引入，`nav+11.9ms` 以 High 优先级请求，必载
- `katex-DhON-x74.js` 259KB：`lib/markdown.ts:2` 静态 `import rehypeKatex`，**无公式的页面也会拉**
- `esm-C2hBnzYj.js` 611KB：`react-syntax-highlighter` full Prism，420 个语言，`evaluateModule` **135.2ms**，CPU profile self 149.8ms（24.2% busy）
- **作用域：TBT/INP，不是 LCP**（§5.5）
- 改法：`PrismLight` / `PrismAsyncLight` + 按需 `registerLanguage`；`components/FileViewer.tsx` 去静态 Prism import；katex 改 dynamic import

**CPU-2｜初始 transcript 提交 `ne` 106.4ms** — CI 高

- 位于 `nav+210.9–317.9ms`，是 LCP render delay（355ms）的真正主体
- `ne` 是 React Scheduler work loop，不是业务函数
- 其中 `nav+272.0ms` 的 `Layout 27.8ms (dirty=772)` 由 `useAgentSession.ts:494-499` 的 `scrollToBottom → scrollIntoView` 与 `:2395-2407` 的初始 `useLayoutEffect` 同步强制
- 改法：降初始渲染量（`ChatWindow.tsx:589` 的 `INITIAL_VISIBLE_COUNT=32`）才是有效手段；换 rAF 只挪动那 27.8ms，收益上限就是 27.8ms

**CPU-3｜流式每帧 React commit** — CI 中

- `(program)` 718.1ms（58.1% busy）、`W`（react-dom `bubbleProperties`）42.2ms、`set nodeValue` 34.1ms、`requestAnimationFrame` 20ms、`scrollIntoView` 63.4ms
- delta 合并（`lib/text-delta-batcher.ts`、`useAgentSession.ts:406-412`）与滚动 rAF 合并（`:1433-1441`）**都已存在**，剩余成本是 reconcile/commit 本身
- 窄优化：`scrollIntoView` → `container.scrollTop = container.scrollHeight`
- 注意 `(program)` 无法直接归因，需要 CDP Profiler 或 V8 runtime call stats 才能继续拆

### 6.4 内存 top 3

**MEM-1｜每次选中会话无条件 bootstrap 一个服务端 AgentSession** — CI 高（机制）/ 中（量级）

- `hooks/useSubagentTree.ts` 的 `void refresh()` 在 `pollEligible` 判断**之前** → 任何宽度、任何面板状态，每次选中会话都发一次 `/subagents`
- `app/api/agent/[id]/subagents/route.ts:59-66` 的 `startRootWrapper()` 随即 `startRpcSession()`
- `SessionManager.open()` 全量解析整个 JSONL（1KB–19.43MB）
- 单会话边际 RSS：**空会话 ~1 MB**，大会话（单文件 11–19MB）**~4 MB**；次线性于文件大小
- 本实例 `PI_WEB_IDLE_TIMEOUT_MS=0` → 永不回收（§6.2）
- 改法：在"无 live/queued run"时只返回 `durableTree()`，判定用 `listSubagentRuns()` + `isChildRunning()`（`route.ts:40-42`），不要用 `rpcAvailable`。风险：误判会让 live 圆点与 steer/interrupt 消失，并漏掉 `rememberLiveChildren`（`route.ts:125-135`）对侧栏 running 集合的贡献。同时把宽屏计数轮询与面板 live 树解耦

**MEM-2｜会话列表缓存是假的** — CI 高

- `lib/session-reader.ts:537` 声明 `__piSessionListCache`，`:543` 只在 `invalidateSessionListCache()` 里置 undefined，**全仓库无读取点**；而 `app/api/agent/[id]/subagents/route.ts:45-47` 的注释宣称 30s TTL
- `listAllSessions` 的 `__piSessionListPromise` 只在 `.finally()` 清空，**仅去重并发调用，无跨调用 TTL**
- 结果：每次 1.5s 轮询都跑一次 `collectTopLevelJsonl()` 的 `readdirSync`（两层目录）+ `SELECT * FROM files` + 每个唯一 cwd 的 `resolveProject()`
- 实测该端点 6.2–22.5ms（中位 7.3ms，返回 112B）→ 按 1.5s 计 ≈ **0.47% 单核/会话**，是 CPU/IO 浪费而非内存持有者
- 改法：真正实现 30s TTL，或删掉声明并修正注释

**MEM-3｜历史渲染窗口单调增长** — CI 中（**定性为 DOM/性能项，不是内存项**）

- `requestedVisibleCount` 写入点仅 `ChatWindow.tsx:589/642/647/657/806-808`；`growVisibleCount` 只加不减（`lib/chat-lazy-load.ts:31-38`），`getVisibleRenderWindow` 仅尾部切片（`:11-18`），`:657` 只在 sessionKey 变化重置
- `revealHistoryForMinimap` 用 `Math.max(current, messages.length * 2)`（`ChatWindow.tsx:806-808`），在最小地图交互时会把整段 transcript 全渲染
- 但 `buildChatRenderPlan` 对所有 messages 建 `plan.items` 并 useMemo 缓存（`ChatWindow.tsx:596-601`），**与 visibleCount 无关**，所以窗口只决定 DOM/fiber
- 边际内存 ~1–2MB 且被 transcript 长度封顶
- 真正难点是 `lib/chat-lazy-load.ts` 的 sentinel 状态机（`absorbing` / `armed` / `pendingUserScroll`）：裁掉顶部窗口会触发 observer 自激、prepend 恢复错位、anchor 被裁掉。另外 `getMinimumVisibleRenderCount`（`:48-64`）把窗口下限顶到"最后一条 user 消息到尾部"的距离，`lastUserMsgRef` 必须保持挂载

### 6.5 落选项

| 项 | 落选理由 |
|---|---|
| MEM-3 Fiber + 内联样式（原判断） | 相关量约 1.2MB（Fiber 1.11MB + `CSSStyleDeclaration` 0.07MB），与 MEM-1 差两个数量级；3.9 fiber/节点是 React 固有模型 |
| 替代第三项候选（未验证） | `transcriptEntryCache` / `windowEntryCache`（`session-reader.ts:1045,1051`，上限 2×16MB + 4）在超大 tool-result 会话下的实际驻留 |

---

## 7. 已证伪与已降级的判断

| 原判断 | 修正 |
|---|---|
| esm 的 135ms 落在 LCP render delay 里 | 帧在 nav+337.6 提交，eval 在 nav+347.4 才开始 → 属 TBT/INP |
| "语法高亮 + remark/hast 宿主"同在一个 chunk | 拆成 `esm`（full Prism）与 `markdown`（remark/hast）两个 chunk |
| `ne` 是热点函数 | `ne` = React Scheduler；真凶是 `scrollToBottom→scrollIntoView` |
| rAF 能消除 27.8ms Layout | 只挪位置，不减少总量 |
| 每 delta 触发一次 `scrollIntoView` | 已做 rAF 合并 |
| `up 68ms` | `CpuProfiler::StartProfiling` 伪迹，删除 |
| 峰值 25% 单核 | 20%/21%，且是 1 秒瞬态 |
| scroll trace 测了"历史加载" | 测的是静态列表滚动；"历史加载"实为本地窗口扩张 |
| 截屏污染所有绝对数字 | 影响集中在 Browser 进程；主线程差值 ~2–3pp |
| 宽屏 → 轮询 → 建 wrapper | bootstrap 与宽度无关；宽度只门控重复轮询 |
| "10 分钟后回收" | 轮询不重置 idle；本实例 idle 回收被禁用，永不回收 |
| 8–9MB/会话 | ~1MB（空）/ ~4MB（大会话） |
| `/api/sessions` 重复 3 次 | 2 次 |
| 浏览器堆 20–30MB | 未 GC 读数；GC 后 11.7–25.6 MB |
| 无内存泄漏 | 降级为**低置信度** |

---

## 8. 未闭合项

### 8.1 服务端精确归因（需要重启服务端）

审计要求的三点对照实验未做，需要以 `node --expose-gc` 启动实例：

1. 记录基线 `process.memoryUsage()` + `/proc/<pid>/status` VmRSS
2. 只对 N 个文件调 `SessionManager.open`（不建 services）→ 隔离 transcript 载荷
3. 建 services 并 `global.gc()` 后读 `heapUsed` → 隔离 wrapper 固定开销
4. 用 `PI_WEB_IDLE_TIMEOUT_MS=30000` 等 wrapper 全部 shutdown 后再读一点
5. 每点 n≥3

建议在独立端口起临时实例，不动现有的 30141。

### 8.2 其他

- **`(program)` 的归因**：需要 CDP Profiler 或 V8 runtime call stats，才能判断那 718ms 里 IC/runtime/编译各占多少
- **全作用域 CPU**：本次只统计 renderer 主线程。同场景统计 Compositor 线程、GPU、Browser 进程需要另做
- **泄漏判定**：需要两次快照夹住"开/关 N 会话"，每次前 `HeapProfiler.collectGarbage`，按构造器与 retainer 做数量差分，并离线算 dominator tree（retained size）
- **重复采样**：本次多为单次或 n=3。要误差棒需 n≥5 取中位数+IQR（安静机器）。CPU 节流只用于判断"CPU-bound vs wall-bound"，不能给误差棒

---

## 9. 附录

### 9.1 脚本清单（`docs/perf/`）

| 脚本 | 用途 |
|---|---|
| `analyze-trace.mjs` | 从 trace 重建 renderer 主线程 CPU profile，输出 busy/util/分类/Top frame/按脚本聚合 |
| `timeline.mjs` | 逐秒 busy/idle 直方图 |
| `forced-reflow.mjs` | 定位 `Layout` / `UpdateLayoutTree` 及其调用栈、>30ms 任务分解 |
| `load2.mjs` | compile/eval 事件与阶段累计 |
| `lcp-timeline.mjs` | LCP candidate 与模块 eval/Layout 的统一时间轴 |
| `heap-analyze.mjs` | 堆快照浅层统计（按类型/构造器/大小） |
| `heap-inspect.mjs` | 指定构造器的 retainer/referent 链 |
| `cdp-remeasure.mjs` | 独立 CDP 客户端：Profiler + Tracing + 真实滚轮翻页，断言 Screenshot=0 |
| `cdp-s9.mjs` | 视口宽度 A/B + 文件大小分组，测服务端 RSS |
| `cdp-width.mjs` | 宽度闸门单点验证（1000px vs 1600px 轮询次数） |
| `cdp-requests.mjs` | 加载/翻页两阶段请求清单与游标请求 |

Node 需要 `export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH"`；堆分析加 `--max-old-space-size=6144`。

### 9.2 复现命令

```bash
# 1) 起独立 Chrome（无 MCP、无 screencast）
/usr/bin/google-chrome --remote-debugging-port=9223 --remote-allow-origins='*' \
  --user-data-dir=/tmp/pi-clean-profile --no-first-run --window-size=1600,1000 about:blank

# 2) 干净复测（n=3，真实滚轮翻页）
SESSION_ID=<session-uuid> CDP_PORT=9223 RUNS=3 SETTLE_MS=6000 PAGE_STEP_MS=600 \
  node docs/perf/cdp-remeasure.mjs

# 3) 宽度闸门
node docs/perf/cdp-width.mjs

# 4) 服务端 A/B（先写好 /tmp/groups.json）
SERVER_PID=<pi-web-pid> SETTLE_MS=10000 node docs/perf/cdp-s9.mjs

# 5) 分析已保存的 trace
node docs/perf/analyze-trace.mjs /tmp/trace.json.gz
node docs/perf/lcp-timeline.mjs
```

### 9.3 trace / 快照产物

本轮产物在 `/tmp`，重启会丢失：`pi-trace-load.json.gz`、`pi-trace-stream.json.gz`、`pi-trace-scroll.json.gz`、`pi-trace-mcpsession.json.gz`、`pi-heap.heapsnapshot`、`remeasure-result.json`、`s9-result.json`。

### 9.4 隐私说明

本文档中的会话 UUID 已用 `<session-uuid>` / 分组描述替代，未写入真实会话标识与内容。

---

## 10. 行动建议（按收益/成本排序）

1. **`GET /api/agent/[id]/subagents` 在无 live/queued run 时只返回 `durableTree()`** — 同时消掉无条件 bootstrap 与宽屏重复轮询两处开销。收益最大、改动最小，但必须谨慎处理 live 判定（见 §6.4 MEM-1 的风险）。
2. **修 `listAllSessions` 缓存** — 真正实现 TTL 或删除误导性声明与注释。
3. **`/api/sessions` 客户端去重** — 每次加载 2 次 × 155KB。
4. **CPU-1 的 chunk 图** — `PrismLight` 按需注册 + `FileViewer` 去静态 import + katex 改 dynamic。定位 TBT/INP。
5. **CPU-2 的初始渲染量** — 复核 `INITIAL_VISIBLE_COUNT` 与 `getMinimumVisibleRenderCount` 的下限是否过松。
6. **MEM-3** — 需要先定方案（sentinel 状态机 + 顶部窗口回收），不属于快速修复。

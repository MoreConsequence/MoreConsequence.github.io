---
title: "MCP stdio 延迟分解与进程冷启动成本地板"
description: "把 MCP stdio 工具调用拆成五段实测：进程冷启动是地板（spawn→首字节 p50 35.83 / 97.88ms，占握手 98% / 96%），工具数量成本只落在列表段（payload 两形态 ×9.5 左右；node 列表 RTT 0.12→0.24ms、SDK 落在噪声内），node 形态 16× 并发只多付 0.37ms。30 轮三档诊断把 2.7 倍形态差拆开：63ms 差额约 60ms 来自 SDK/zod 导入，构造与注册约 5ms（手写版自身 1.5ms 为减项）。测量给宿主超时分层一个与源码相容的动机假设：Codex 把启动段做成每 server 可调；Pi client 层 30s 是逐请求上界，initialize 也走它、自举落在窗口内，transport 层三级退出常量管包装器退场。同机比较，不外推。"
publishedAt: "2026-12-01"
updatedAt: "2026-12-06"
tags: ["Agent", "MCP", "延迟", "性能剖析", "进程管理", "系统设计"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# MCP stdio 延迟分解与进程冷启动成本地板

## 前言

估算 Agent 工具调用成本时，常见口径是「每次模型往返加一点序列化开销」。本文在同一台机器上把 MCP stdio 调用拆成五段实测，发现这个口径漏掉了最大的一段：进程冷启动。

用就绪标记拆开握手后，进程自举（`spawn()` 返回到首个输出字节）p50 为 35.83ms（手写 node）与 97.88ms（官方 SDK），占握手的 98% 与 96%；就绪后的 initialize 往返只有 0.66 与 3.89ms。[E-11] 把「调用」当「函数」估成本，漏算的是一整段随 server 形态变化的固定成本。

判据：MCP 成本按「握手段 + 每调用 + 列表」三笔账分算。Codex 把启动等待做成每 server 可调参数；Pi 把请求超时（30s 上界）与包装器退场分成两层（§5）。[E-07][E-18]

**TL;DR：** 一次 MCP stdio 调用的成本是五段而非一个数；把占握手 98% / 96% 的进程冷启动摊进「每调用开销」，是最常见的估算误差源。

> **核心命题卡**
> - **核心问题**：一次 MCP 工具调用的延迟由哪些段构成，各段真实量级是多少？
> - **核心判断**：五段拆解——冷启动（35.83 / 97.88ms，占握手 98% / 96%）、initialize（0.66 / 3.89ms）、列表（0.12 / 3.53ms）、首次调用（1.46 / 1.50ms）、热调用（1.41 / 0.27ms；50ms 负载 52.35 / 52.56ms）。冷启动 2.7 倍形态差中约 60ms 来自 SDK/zod 导入，构造与注册约 5ms。
> - **反直觉读数**：工具数 20→200，单调用 RTT 不动，仅列表 payload 增约 9.5×（2.86→27.36KB / 4.82→45.88KB）；node 16× 并发完成 p50 只挪 0.37ms（0.7%），无排队级增长（§4）。
> - **适用边界**：同机比较（macOS arm64、node v24.19.0、30 轮/组）；`npx`/`uvx` 包装器开销未核实；读数为下界。
> - **跳读索引**：五段与口径 → §1；冷启动地板 → §2；工具数 → §3；并发 → §4；超时分层 → §5；边界与复算 → §6。

## §1 延迟栈有五段，估成本要三笔账分开算

![图 1 · 单次连接生命周期的五段延迟栈（两形态实测 p50，对数刻度）](/images/mcp-call-latency-teardown-fig-1.svg)

> **图 1**：五段实测 p50 排在同一条对数时间轴上；下条为两形态共用 0–110ms 线性刻度的握手构成条，条长即总量 36.49 对 101.77ms（约 2.8×）。一句话读数：冷启动占握手 98% / 96%，复用与摊销不在「单次连接生命周期」的图内。[E-11]

先把测量口径交代清楚——这是本文所有数字的契约。测量在单机完成：macOS 27.2.1（arm64，Apple Silicon），node v24.19.0，server 与 harness 同版本；SDK 形态用 `@modelcontextprotocol/sdk` 1.32.2 加 zod 3.25.76。每组 30 轮报 p50/p95/p99，原始样本落盘在 `experiments/mcp-latency/results/*.json`。[E-11]

两种 server 形态共享同一工具清单：`tools/list` 均返回 N 个 dummy 工具加一个 `echo_sleep`。但 wire 层 schema 不完全相同：SDK 版补了 `$schema`、`execution.taskSupport` 与 `additionalProperties:false`，N=20 时 payload 为 4,820B 对手写版的 2,859B。跨形态比较是整栈比较，不是逐字节同 schema 对照。

运行栈的差异是另一半——一个是手写 JSON-RPC（零依赖，`node:readline` 逐行分帧），一个是官方 SDK 的 `McpServer` + `StdioServerTransport`。脚本与条件全量记录在 `experiments/mcp-latency/README.md`，可复算；工具面的版本变更（rev 1 → rev 2）也记录在同一 README。

每轮按固定顺序驱动一台全新 server：spawn（记 spawn→首字节）→ `initialize` 往返（记 init RTT）→ `tools/list`（记 tools_list 与 payload 字节数）→ 第 1 次 0ms 调用（call_cold）→ 第 2-4 次 0ms 调用（call_warm，每轮 3 个样本）→ 一次 50ms 负载调用（call_50ms，作为热调用段的注记：50ms 工具本体加协议与调度开销）。五段各自成样本集，段与段之间共享同一进程。

握手段内部还有一层要拆开：进程冷启动与 initialize 往返在 v1 口径里混在同一个数字里（server 启动静默时两者拆不开）。v2 口径给两个 server 各加了一条无 id 的 JSON-RPC 就绪通知 `{"jsonrpc":"2.0","method":"notify/ready"}`。

就绪标记写在「进程可接受输入」的时刻：手写版在 readline 建立后直写，SDK 版在 `await server.connect()` 返回后直写（此时模块导入、`McpServer` 构造、N+1 次工具注册与传输层启动均已完成）。

harness 记录三个时刻并输出两组读数：

1. **t0**：取在 `spawn()` 返回之后，不含 spawn 调用本身；
2. **首个输出字节**：产出 `spawn_to_first_byte`（进程冷启动加装配）；
3. **initialize 响应**：按轮由同一次握手减 `first_byte` 派生 `init_rtt`（纯协议往返）。

harness 对无 id 消息天然忽略，就绪标记不进任何 RTT。v1 结果文件保留未动（早期脚本，工具面 rev 1，[E-01]–[E-03]）；拆分读数来自四份 `*-split-r30.json`（含 node N=20 的 `--tag rep` 重复运行），正文 §2 起以拆分口径为主线。

「全新 spawn」这个取舍要单独交代：server 进程每轮重建，对应「宿主为每次会话建立连接」的口径，让 handshake 段包含完整的进程冷启动。如果复用进程，握手段会混入上一轮的缓存状态，冷启动读数就不再是地板。代价是 30 轮付了 30 次冷启动，用时间换样本独立性。§4 的并发模式则相反——同一进程内做 K 组并发，测的是热态下的排队行为。两种口径各测各的段，读数不混用；五段框架对两种口径都成立，变的只是握手段的触发次数。

为什么是这五段？因为它们各自对应一个不同的成本触发器。spawn→首字节与 initialize 往返的触发器都是「连接」，但前者的量级由 server 形态（运行时、依赖闭包、框架装配）决定，后者由协议处理路径决定，拆开才能分别定价；列表段的触发器是「工具集变化」（静态部署近似一次，动态挂载按变更频率）；冷调用段的触发器是「进程内首次执行某条路径」；热调用段的触发器是「每次调用」——它是唯一与调用次数线性相关的段。

50ms 负载调用不算第六段：它的主体是工具本体的固定工作时长，放进测量只是给热调用段标定协议与调度开销（实测 52.35 / 52.56ms，扣掉 50ms 后为 2.35 / 2.56ms）。五段设计让「哪个变量触发哪段成本」可以直接从读数读出——这正是 §3、§4 两个不变量分析的基础。

读数之前先钉条件表，正文所有数字只在以下条件下成立：

| 项 | 内容 |
| --- | --- |
| 机器 | macOS 27.2.1（Build 26B131），arm64，Apple M1 Pro，无容器；[E-14] 环境快照记 Darwin 27.2.0（内核串版本，与系统版本号不同源） |
| Node | v24.19.0（server 与 harness 同版本） |
| SDK | `@modelcontextprotocol/sdk` 1.32.2，zod 3.25.76（package.json 声明 `^1.25.1`，2026-11-30 安装） |
| 轮数与分位数 | 每组 30 轮，p50/p95/p99；warm 段每轮 3 样本（n=90） |
| 负载 | server 侧 `setTimeout(sleep_ms)`；协议为逐行 JSON-RPC over stdio |
| 脚本与样本 | `experiments/mcp-latency/{tiny-server,sdk-server,measure}.mjs`；原始样本 `results/*.json` 含 `raw` |
| 禁区 | 同机相对比较；不外推生产；`npx` 包装器开销未核实 [E-05] |

> **表 1**：测量条件与口径——所有数字只在以上条件下成立，换机、换版本、换形态（尤其换到带依赖解析的真实包）都要重测，环境快照另见 [E-14]。

全量读数先上桌，后文按段分析：

| 组（30 轮，face rev 2） | spawn→首字节 p50 | init RTT p50 | 聚合 handshake p50 | tools/list p50 | payload | call_cold p50 | call_warm p50 | call_50ms p50 | 样本文件 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| node 最小，N=20 | 35.83ms | 0.66ms | 36.54ms | 0.12ms | 2,859B | 1.46ms | 1.41ms（n=90） | 52.35ms | `node-n20-split-r30.json` [E-11] |
| node 最小，N=20，重复运行 | 35.34ms | 0.68ms | 35.92ms | 0.11ms | 2,859B | 1.46ms | 1.40ms（n=90） | 52.34ms | `node-n20-split-rep-r30.json` [E-12] |
| node 最小，N=200 | 34.46ms | 0.63ms | 35.16ms | 0.24ms | 27,359B | 1.48ms | 1.41ms（n=90） | 52.35ms | `node-n200-split-r30.json` [E-11] |
| 官方 SDK，N=20 | 97.88ms | 3.89ms | 101.81ms | 3.53ms | 4,820B | 1.50ms | 0.27ms（n=90） | 52.56ms | `sdk-n20-split-r30.json` [E-11] |
| 官方 SDK，N=200 | 98.27ms | 4.07ms | 102.41ms | 3.79ms | 45,880B | 3.04ms | 0.27ms（n=90） | 52.53ms | `sdk-n200-split-r30.json` [E-11] |
| node 并发 K=1/4/16 | — | — | — | — | — | — | — | 52.41 / 52.43 / 52.78ms（完成时刻） | `node-n20-conc1-r30.json` [E-04] |
| SDK 并发 K=1/4/16 | — | — | — | — | — | — | — | 54.48 / 51.48 / 53.25ms（完成时刻） | `sdk-n20-conc1-r30.json` [E-04] |

> **表 2**：七组读数与样本文件一一对应（handshake 为「spawn→首字节 + init RTT」聚合，p95/p99 见文件——node spawn p99 37.53 / 37.08ms、SDK 140.07 / 186.46ms，N=20 / N=200；各文件 `raw` 含每轮原始读数，v1 聚合文件仅作历史对照，条件与口径见表 1 与 README）。聚合 handshake 与两段 p50 之和差 0.05 / 0.04ms，这是百分位不可加：分位数各自排序后不能相加。

估成本的账本从五段收敛成三笔，先把三个术语钉死：**冷启动段** = spawn→首字节；**握手段** = 冷启动段 + init RTT；**启动段** = 握手段 + 首次列表。

三笔账各自对应不同触发次数：
1. **握手段**（按连接次数）：聚合量级 36.5~101.8ms，随形态变化；
2. **每调用段**（按调用次数）：热调用 RTT 0.27~1.41ms 加负载（首次调用另有 1.46 / 1.50ms 一次性效应）；
3. **列表段**（按会话或刷新次数）：`tools/list` RTT 加 schema 进上下文的 token 成本。

混成一笔「每调用开销」的估算，误差主要来自把第一笔摊到了错误的分母上。

用拆分读数做一遍摊销数学：假设会话内对同一 server 发起 100 次调用且全程复用连接，node 握手段 36.54ms 摊到每次仅 0.37ms，热调用 1.41ms，平均 1.78ms（握手占 21%；SDK 同一算式 1.02 对 1.29ms，占 79%）。

若换成「每次调用前重启 server」（连接不复用），每次调用变成 36.54 + 0.12 + 1.46 ≈ 38.12ms，握手段占比飙到 96%。同一组读数，连接策略决定握手段是二成还是九成六——成本估算必须显式声明「连接复用假设」。

本文的测量脚本每轮只 spawn 一次，随后在同一进程内完成 5 次调用（§1），对应前一种口径：握手段按 5 次调用摊薄约 7.3ms/次（SDK 约 20.4ms/次），长会话里调用更多、摊得更薄。「每次调用前重启」那一档（每次约 38.12ms）是反模式的推算值、不是上界（冷启动尾部与重连开销另计），本文没有按那档测。

## §2 进程冷启动是地板：2.7 倍形态差，约九成来自模块导入

五段里最大的一段不出现在任何调用里，出现在连接建立时。拆分口径把它直接测了出来：node 最小形态的 spawn→首字节 p50 是 35.83ms——node 运行时自举、模块加载、readline 管线搭建，就绪通知写出，全程不含任何协议往返；SDK 形态的同一读数是 97.88ms，冷启动是手写版的 2.7 倍。[E-11]

两形态的依赖闭包规模不同：SDK 形态的 lockfile 除根包外有 95 条条目，手写版零第三方依赖 [E-13]。这份差额的去向，用一次三档诊断测了出来（`module-split.mjs`，2026-12-01，每档 30 轮，t0 与 `measure.mjs` 同约定），同一会话内的 p50：

| 档位 | 内容 | 启动 p50 |
| --- | --- | --- |
| baseline | `node -e` 空启动，只写一行 | 30.30ms |
| imports | 空启动 + 导入 `server/mcp.js`、`server/stdio.js`、`zod` | 90.63ms |
| full-20 | 完整 SDK server（`sdk-server.mjs`），N=20 | 95.25ms |
| full-200 | 完整 SDK server，N=200 | 95.00ms |
| tiny-20 | 完整手写 server（`tiny-server.mjs`），N=20 | 31.83ms |
| tiny-200 | 完整手写 server，N=200 | 32.04ms |

> **表 3**：启动段三档诊断（各 30 轮，p50）——档位从「解释器空启动」逐层加到「完整 server」，差额落在哪一层就是哪一层的成本；诊断绝对值与表 2 不同会话（full-20 95.25ms 对表 2 的 97.88ms），只用于同会话内的份额拆分 [E-19]。

SDK 与手写形态 63.4ms 的差额里，模块导入约 60.3ms（约 95%），`McpServer` 构造、N+1 次工具注册与 transport 启动合计约 4.6ms；手写版相对空启动多出的约 1.5ms 为减项，60.3 + 4.6 − 1.5 ≈ 63.4ms 三项闭合。

N 从 20 加到 200，启动读数几乎不动（95.25 对 95.00ms），注册次数在启动里不可见。[E-19] 冷启动因此不是「进程的物理常数」，而是实现栈的函数——换个 server 库地板翻近三倍，差额约 95% 在模块导入层。

initialize 往返（init_rtt）在冷启动之后另算：node 0.66ms、SDK 3.89ms（p50），分别只占各自握手的 2% 与 4%。两条地板线的差距全部来自「server 是什么」，与工具数量无关。

§3 的 N=200 组 spawn→首字节也印证了这一点：node 34.46ms（较 N=20 三次下沿 34.87ms 低 0.41ms），SDK 98.27ms（较上沿 98.02ms 高 0.25ms），均小于各自三次运行的极差（0.96 / 1.27ms）。

这段地板在「把工具调用当函数调用」的心智模型里完全不可见：函数调用没有进程自举，第 i 次调用和第 1 次同价。MCP stdio 的现实是每个连接都要重付一次地板，且高度由实现形态决定。

本文两个形态都是极简脚本或纯协议库；真实 `npx`/`uvx` 类 server 在地板之上还要加依赖解析与下载开销，实际地板更高（本轮未能核实，§6 说明原因），本文读数是下界。

但「模块导入」仍不是可互换的单位：60.3ms 是这套 SDK/zod 依赖树在本机的加载与编译代价，换一套依赖树要重测；诊断也没有把模块解析、编译缓存与执行三段隔离。选型时只需记住方向：把依赖闭包放进启动预算。

init RTT 一段同样形态相关（0.66 对 3.89ms，约 6 倍）：SDK 的 initialize 要做协议版本协商、能力交换与系统信息装配（`@modelcontextprotocol/sdk@1.32.2` 的 `dist/esm/server/index.js:L259-L270`）[E-16]，绝对量级仍在个位毫秒级。

对部署侧的含义：延迟敏感场景里，先量自己 server 的启动段再选形态——2.7 倍与「模块导入约 95%」是这套依赖树的读数，能当方向，不能当「依赖包数换算毫秒」的系数。

冷启动段还回答了一个 UX 问题：用户感知的「第一次工具调用慢」有多少来自协议层。以 SDK 为例，首调用等待 ≈ 冷启动 97.88ms + init 3.89ms + 冷调用 1.50ms ≈ 103ms（含首次列表约 107ms），此后热态回到 0.27ms。

对比「每调用重启」（每次 103ms+），连接复用把首调用的固定成本从「每次都付」变成「只付一次」，在长会话里是数十倍的累计差。UX 层的体感（「第一次特别慢，之后还行」）正是握手段在付账。

边界同样要说清：连接复用有代价，它把「server 崩溃后谁负责重连」变成了宿主的问题。本文测量里每轮全新 spawn，等价于「宿主为每次会话冷启动一次」的上界口径；常驻连接的真实口径还需要加上崩溃重连的冷启动次数——重连频率取决于 server 稳定性，无法从本文读数推出。

冷调用与热调用的分离回答了另一个常见误估：第一次调用额外付多少。SDK N=20 读数是 call_cold 1.50ms 对 call_warm 0.27ms（另一次运行 2.42ms，N=200 为 3.04ms）——首次效应存在但只在毫秒级波动，本文未对其来源做隔离，不把它当稳定常数。

node 手写形态则是 1.46 对 1.41ms，差 0.05ms——首次效应在读数上不可见；手写版的 handler 没有显式懒初始化，但 0.05ms 不足以把 JIT/缓存首执行与噪声分开。[E-11][E-12] 两组读数合起来的含义是：首次效应存在但量级在毫秒级，远小于冷启动段；把「第一次调用特别慢」归因于 JIT 或模块加载的直觉，在这组数据里最多解释毫秒级差异，解释不了数十毫秒差异——那是进程冷启动的账。

还有一个反直觉的段：SDK 的热调用 RTT（0.27ms）反而比手写版（1.41ms）低。两个栈的逐行分帧方式不同（手写版走 `node:readline` 事件回调，SDK 走流式增量解析），但本轮未对以下四个候选做隔离实验，先把候选与判别实验并排列出：

| 候选解释 | 判别实验 | 预期读数（解释成立时） |
| --- | --- | --- |
| 分帧路径：逐行回调 vs 流式增量解析 | 同一传输层换两种分帧（readline / `TextDecoderStream` 分块），其余不动 | 两形态的热调用差缩小或反转；差额集中到解码与回调调度 |
| 序列化成本：两栈对同一 payload 的编解码路径不同 | 固定分帧，分别测 1KB 与 32KB 响应的编解码耗时 | 差随 payload 放大；小 payload 下差消失则排除 |
| 管道调度：小块写的 flush 次数与 socket 调度不同 | 同一进程内 loopback 写 1KB / 32KB，比对写出到首字节 | 差随写入块数与块大小变化；单块写时差消失则指向管道 |
| 客户端记账：SDK 在 transport 层多一层请求包装 | 在两栈记录「写出、首字节、解析完成」三个时间戳 | 差额落在解析完成段；写出段两边接近 |

> **表 3b**：反向热调用差的四个候选与判别实验——预期读数是设计判据，本轮未做隔离实测；按成本排序，分帧互换最便宜，应最先跑。由于形态间比较都在同段内自洽（冷启动对冷启动、热调用对热调用），跨段不混算，该未隔离项不影响全文任何主论断。

尾部方差也要交代，因为它影响 p99 的读法，而且拆分口径把方差的位置标了出来：

| 段与口径 | p50 | p99 |
| --- | --- | --- |
| node spawn→首字节（v2） | 35.83ms | 37.53ms |
| SDK spawn→首字节，N=20（v2） | 97.88ms | 140.07ms |
| SDK spawn→首字节，N=200（v2） | 98.27ms | 186.46ms |
| init RTT，node / SDK（v2） | 0.66 / 3.89ms | 0.81 / 4.66ms |
| node 同配置三次独立运行 spawn→首字节 p50 | 34.87 / 35.34 / 35.83ms | — |

> **表 4**：尾部方差集中在冷启动段（SDK 的 p99 在 N=20 组 140.07ms 对 p50 97.88ms，N=200 组拉到 186.46ms 对 98.27ms），initialize 往返的尾部很小（0.81 / 4.66ms）；30 轮对 p99 只是下限样本，且 p99 单点本身随组波动，读作「本机本轮的尾部样本」而非稳定估计 [E-11][E-12]。

尾部抖动集中在冷启动段本身，initialize 往返的 p99 只有 0.81 / 4.66ms。30 轮对 p50 是足够的，对 p99 只是下限样本数；读本文的 p99 时应该当作「本机本轮的尾部样本」，不能当稳定估计。

这个方差分布本身就是「启动等多久」的直接输入：启动阶段里冷启动段占大头——p99 在极简 server 上已达 37.53ms，官方 SDK 达 140.07ms（N=20）/ 186.46ms（N=200），复杂 server 应按此数倍留余量。

宿主里对应这段等待的直接旋钮是 Codex 的每 server `startup_timeout_sec`；Pi 没有启动超时参数，其 30s 为逐请求上界（initialize 也走它，§5 展开）。[E-08][E-11][E-18]

## §3 工具数量进列表不进单调用：按「列表 × 会话」记账

![图 2 · N=200/N=20 的段比值：只有列表 payload 稳定随 N 走（×9.5）](/images/mcp-call-latency-teardown-fig-2.svg)

> **图 2**：N=200/N=20 的段比值——payload 两形态都稳定 ×9.5 左右；单调用与握手段的比值贴着 ×1.0 移动（SDK 的 call_cold ×2.03 是 N=20 组 1.50ms 对 N=200 组 3.04ms 的跨组比；N=200 仅一次运行，工具数效应与运行间方差分不开，不按工具数量效应解读）；列表 RTT 随不随动由处理栈决定（node ×2、SDK ×1.07 落在 26% 运行间方差内）。[E-11][E-12]

工具数量的成本归到哪里，是第二个常见误估。两形态用同一脚本补测了 N=200（face rev 2）：node 握手几乎不动（spawn→首字节 34.46ms，与 N=20 极差 0.96ms 相容），单调用不动（call_warm 1.41ms），仅列表段 RTT 从 0.12ms 翻倍到 0.24ms、payload 从 2,859B 涨到 27,359B（×9.57）。[E-11][E-12]

SDK 形态给出同一结论的强版本：spawn→首字节 97.88 → 98.27ms、call_warm 0.27 → 0.27ms、call_50ms 52.56 → 52.53ms 都不动，payload 4,820 → 45,880B（×9.52），而列表 RTT 3.53 → 3.79ms（+7%）——SDK 列表段两次同配置运行的波动是 26%（3.53 对 2.62ms，见下文重复性对照），+7% 落在噪声内，不构成随 N 的增长。

直觉「工具越多每次调用越贵」在两组读数上都不成立：在本文两种实现里，单次调用的 RTT 由「一条请求加一条响应」的序列化与调度决定，与 server 里注册了多少工具无关（这是实现属性，协议层不保证——若某实现在每次调用时遍历全部工具做校验或路由，工具数就会进入调用路径，本文未测这类实现）。

列表 RTT 对 payload 的敏感度同样是处理栈属性：同在 ×9.5 的 payload 增长下，node 的列表 RTT 翻倍（0.12 → 0.24ms），SDK 只动 +7%（落在 26% 的运行间方差内）；两形态的分帧/流处理差异是候选解释，本测量没有把分帧从 JSON 序列化、对象构造与写管道里隔离出来。工具数量的成本集中落在 `tools/list` 的 payload 与后续把 schema 注入上下文的 token 成本上，这一点两形态一致。

这组读数给出一条可以直接用的记账规则：

| 成本 | 算式 | 本文实测区间 |
| --- | --- | --- |
| 列表延迟 | 列表次数 × 列表 RTT | 0.12~3.79ms（v2，N=20/200 与两形态） |
| 上下文注入 | 列表次数 × payload 换算 token | 2,859~45,880B 对应的 token 数 |

> **表 5**：工具数量的两笔账都按「会话内列表发生次数」计、不按「调用次数 × 工具数」计；payload 换 token 依赖 tokenizer 与内容语言，本文只报字节数（§3 末段）[E-11][E-12]。

两条账都按「会话内列表发生的次数」计，不按「调用次数 × 工具数」计。本文的列表 RTT 都在毫秒级；与延迟账并列的另一本账是 payload 换算成的 schema 注入 token（N=200 时 27,359B 的 schema 文本进入上下文）。本文没有折算 token，「token 侧更重」是与延迟分解互补待验证的方向，不是已测定的结论；边界在 §3 末段交代。

payload 十倍增长还有一个与延迟面交叉的次级效应：列表 payload 越大，server 序列化与宿主解析的每列表成本也可能越大——但两形态的 N=200 对照说明这份效应被处理栈调制（node 翻倍、SDK 落在噪声内），不是 payload 单变量决定的。

两形态同 N=20 的列表 RTT 倍差（0.12 对 3.53ms，约 30 倍）里 payload 只差 1.69 倍（2,859 对 4,820B），大头只能落在处理栈上；同 N=200 时 payload 只差 1.68 倍，RTT 倍差仍有 16 倍（0.24 对 3.79ms）——处理栈才是列表 RTT 的主变量。

分清两者的办法就是单变量对照：同一形态内比（node N=20 对 N=200，工具数与 payload 共线变化，热调用不动、列表 RTT ×2），以及跨形态比（同 N=20，payload 接近、处理栈不同，RTT ×30）。复用框架时保持同一纪律即可。

组设计里有内置的重复可以用来检查稳定性：node N=20 拆分组跑了一次独立的重复运行（`--tag rep`），并发组文件的 phase 段是第三次独立运行。同一配置多次运行相比 [E-12]：

| 读数 | 主运行 | 重复运行 | 第三次（并发组 phase） | 最大相对差 |
| --- | --- | --- | --- | --- |
| spawn→首字节 p50 | 35.83ms | 35.34ms | 34.87ms | 2.7% |
| init RTT p50 | 0.66ms | 0.68ms | 0.65ms | 4.5% |
| handshake p50 | 36.54ms | 35.92ms | 35.51ms | 2.8% |
| tools_list p50 | 0.12ms | 0.11ms | 0.11ms | 8%（0.01ms） |
| call_warm p50 | 1.41ms | 1.40ms | 1.42ms | 1.4% |
| call_50ms p50 | 52.35ms | 52.34ms | 52.31ms | 0.08% |

> **表 6**：node N=20 同配置三次独立运行的逐段对照——最大相对差 = 三次运行极差 ÷ 主运行值，init RTT 的 4.5% 来自 0.66 / 0.68 / 0.65ms 三点、绝对差仅 0.03ms [E-11][E-12]。

spawn、init、handshake 与热调用段的重复性在 5% 内，列表段相对差可到 8%（绝对差 0.01ms 级），不影响任何论断。

SDK 形态两次运行的差异稍大：spawn 97.88 对 96.75ms（1.2%）、列表 3.53 对 2.62ms（26%，差 0.91ms）、call_cold 1.50 对 2.42ms（差 0.92ms）——列表与首次调用在 SDK 形态上不宜用单次读数当稳定估计。

「列表次数」在真实会话里会变，比直觉更容易被低估。声明 `listChanged` 能力的 server 在工具集变化时应当发送 `notifications/tools/list_changed`（"servers that declared the `listChanged` capability SHOULD send a notification"），宿主据此重拉列表。[E-10]

刷新成本 = 列表 RTT（毫秒级）+ 重注 schema 的 token 成本（十 KB 级 payload）。动态挂载 server 的部署里，列表触发频率远高于会话一次；静态部署则几乎是一次性成本——「按会话记账」必须写明触发模型。

payload 换 token 还有语言相关的坑：英文按 4 字节/token 近似大致成立，中文 schema 描述则会被明显低估（每汉字 3 字节，token 密度更高）。本文只报字节数，读者做上下文预算时应实测自己的 tokenizer，别沿用通用系数。

## §4 并发加到 16 倍只多付 0.37ms：串行估成本在这类实现上失效

![图 3 · 并发 K=1/4/16 的完成时刻分布](/images/mcp-call-latency-teardown-fig-3.svg)

> **图 3**：两种事件循环实现在 16× 并发下完成时刻 p50 几乎不动，串行化 server 才会随 K 线性右移（表 7 为一阶推算、未实测）。实心圆为 p50、须线上短竖线为 p95、空心圆为 p99；琥珀描边、浅琥珀填充的圆是该组最大 p99（node K=16 55.89ms、SDK K=1 56.89ms，它就是该行 p99，不另画空心圆），右侧列为每行 p50·p95·p99；node K=1/K=4 的窄间距见底部放大窗（52.30~52.90ms）。[E-04][E-20]

第三个常见估算是「并发工具调用会排队」。实测设计：同一台 server 进程内，K 个 50ms 负载的调用同时发射，记录每个调用的完成时刻；每组 30 轮，每轮发射 K 个调用，K=1/4/16 累计的完成样本数是 30/120/480。node 形态 K=1/4/16 的完成时刻 p50 分别是 52.41 / 52.43 / 52.78ms——K 增大 16 倍只多付 0.37ms（0.7%），没有排队级增长（排队会呈现约 K × 50ms 的线性右移，见本节末表 7）。[E-04]

SDK 形态 54.48 / 51.48 / 53.25ms 呈非单调散布：三组在 `measure.mjs:L141` 按 K=1→4→16 固定顺序连跑，K=1 是首组 [E-17]。首组效应（§2 SDK call_cold 为 1.50~3.04ms）与批次顺序共线，本文不把这 3.0ms 归因于 K。[E-04]

同配置重复运行（`--tag crep`，[E-20]）复现同一形状：54.79 / 51.61 / 53.25ms，K=1 偏高 3.18ms 对主运行的 3.00ms。偏高跨运行可复现，排除了「单次偶发」；但每组固定按 K=1→4→16 连跑，K=1 始终是首组，位置与 K 值仍共线——重复运行没有排除「首组位置」这个解释。

原因在 server 侧的实现形态：两种 server 对 `tools/call` 的响应都走独立的定时器回调，node 事件循环天然并发处理在途请求，16 个 50ms 负载在同一事件循环里并行到期，没有互相排队。

这组读数的适用边界要说清，否则会得出「并发永远免费」的过度结论。它只证明「协议与这两种 server 实现支持在途并发」，不证明任何 server 都如此：如果 server 内部把工具执行串行化（单线程互斥锁、串行队列、上游 API 限速），K 个调用就会排队，完成时间随 K 线性增长——本文没测这类 server，不能替它们下结论。

结论很明确：**串行估成本是一个实现相关的假设，不是协议属性**；排不排队看 server 执行模型，stdio 的 JSON-RPC 帧协议本身不阻止在途并发。

尾部读数两形态不同向：node p99 随 K 上升（52.55 / 52.74 / 55.89ms，重复运行 52.60 / 52.54 / 55.43ms），SDK p99 非单调（56.89 / 53.15 / 54.40ms）。并发尾部比中位数敏感，估 p99 不能沿用单轮 K=1 读数。[E-04][E-20]

协议层对乱序响应的处理也说明一点：K 个调用同时写入 stdin，server 按 16 条独立请求处理，响应按完成顺序返回，客户端靠 `id` 配对——JSON-RPC 2.0 规定响应 `id` 必须与请求一致（"It MUST be the same as the value of the id member in the Request Object."）[E-15]。

串行化 server 按收到顺序回响应，同一个客户端照常工作。协议对两种执行模型都兼容，因此「server 串不串行」不会在握手期暴露，只能靠压测发现。

事件循环式 server 的机制很直接：node 单线程事件循环同时挂起 16 个 `setTimeout(50ms)`，共享同一时间轴并同时到期，依次序列化写回几乎不占时间——排队视角下接近无限服务台模型，队列长度为零。

串行化 server 的形态则相反：服务时长 50ms 且互斥，K 个请求进入 FIFO，第 K 个的完成时刻 ≈ K × 50ms。两种形态的 K=16 完成时刻对照：

| 执行模型 | K=16 完成时刻 | 证据 |
| --- | --- | --- |
| 事件循环并发（本文两形态） | ~52ms，不随 K 变 | 实测 [E-04] |
| 串行化（互斥 / FIFO） | 完成时刻中位数 ≈ (K+1)/2 × 50ms ≈ 425ms；最后一个调用 ≈ K × 50ms ≈ 800ms | 一阶推算（按同时到达、各 50ms 串行），未实测 |

> **表 7**：两种执行模型的 K=16 完成时刻——串行化一行是按完成时刻中位数约 (K+1)/2 × 50ms ≈ 425ms、最后一个调用约 K × 50ms ≈ 800ms 的一阶推算（未实测），只实测事件循环并发一行 [E-04]。

只实测了前者；把后者当作「最坏情况上界」记在心里，遇到串行化 server 时按本文的口径做一阶估算——完成时刻中位数用 (K+1)/2 × 服务时长（K=16 为 425ms），最后一个调用用 K × 服务时长；若按 `measure.mjs:L32-L35` 的零基分位取法（`sorted[floor(p/100·n)]`），同一序列的 p50 落在第 9 个完成、即 450ms——两个口径不要混用，不必重测也能判方向。

并发读数还有一层与 harness 侧的交互：本 harness 用同一个 `Promise.all` 驱动写管道与读分帧，客户端侧没有并发瓶颈（K=16 时完成 p50 只高 0.37ms）。

若宿主对单 server 的 stdin 写管道做了串行排队，完成时间同样会随 K 增长——完整并发成本估算需要分别确认客户端排队、管道与 server 执行模型三段，缺一段都可能把 52ms 估成 800ms。

## §5 测量给出启动超时的动机假设；Pi 的源码把等待与退场分成两层

测量的价值不止于读数：它给两个宿主的超时参数一个与源码形态一致的动机假设——Codex 的参数形状与本文读数相容，Pi 那侧只有源码证据，本文不声称知道作者的设计意图。[E-07]

其中量级大头是冷启动段：p50 在 35.83~97.88ms（N=200 为 34.46~98.27ms）、形态差 2.7~2.9 倍，p99 拉到 37.53ms 与 140.07~186.46ms；initialize p99 仅 0.81 / 4.66ms——超时预算的绝大部分应留给冷启动段。

这样的量分布给「启动该等多久」出了一道无解的题：给小了，慢 server 被误杀；给大了，坏 server 拖住会话。两个宿主把答案放在三层不同的标定上，先并排钉住：

| 标定层 | 参数与默认值 | 标定对象 | 计时起点与最坏等待 | 源码锚点 |
| --- | --- | --- | --- | --- |
| Codex MCP 启动 | `startup_timeout_sec`，默认 30s，每 server 可覆盖 | 启动段的三个顺序窗口：进程创建、initialize、首次 `tools/list` | 三窗各计各时，每窗可拿满配置值，最坏约 3× | `mcp_types.rs:L275,L281,L285`；`rmcp_client.rs:L124,L342-L345,L358-L382,L1199,L1280-L1289` |
| Pi client 请求 | `requestTimeoutMs`，默认 30s，client 级覆盖 | 单个请求往返；initialize 也走它 | 计时从 `armTimeout`（`transport.send` 之前）起算；单页最坏 60s | `client.ts:L38,L50,L220,L420,L439-L441` |
| Pi transport 退场 | `DEFAULT_CLOSE_TIMEOUT_MS` 2,000ms、`STDIN_CLOSE_GRACE_MS` 500ms | 包装器退场：关 stdin → SIGTERM → SIGKILL | 关 stdin 后宽限 500ms；SIGTERM 后最多 2,000ms 升 SIGKILL | `stdio.ts:L7-L11,L31,L152-L179,L211` |

> **表 8b**：三层标定对照——三个参数标定不同对象，最坏等待各自按窗口计，Pi 退场常量的覆盖细节见表 8。三者都以具名常量出现、各留覆盖口；它们是否覆盖常见形态是本文推断，不是仓库声明的设计意图。

三个窗口不是一笔共享预算：进程创建、initialize、首次 `tools/list` 各包一层 timeout，每窗都可能拿满配置值，完整启动路径的最坏等待约 3×（只算 spawn 返回后的两个请求窗口是 2×）。冷启动时间落在 initialize 窗口里——请求在子进程刚 spawn 后就写出，响应要等自举完成。

Pi 的 30s 是逐请求上界：initialize 与首个 `tools/list` 各计一次，单页最坏 60s；若 server 用 `nextCursor` 分页，`listAll` 逐页续请求（`client.ts:L296-L300`，上限 `MAX_LIST_PAGES = 1_000`），每页各拿 30s——要设硬总预算得在宿主侧另加截止时间。

三者不能混算：Codex 标定「启动段等多久」、Pi client 标定「单个请求等多久」、transport 标定「怎么退」，跨层比大小会把失败上界读成成功延迟余量。

Codex 还把调参写进报错文案——超时消息直接给 `config.toml` 片段（`startup.rs:L134-L140`，`.unwrap_or` 只把秒数填进消息）；Pi 请求超时只有 `Request timed out`（`client.ts:L553-L558`），不指向启动参数。[E-07][E-08][E-18]

```ts
// badlogic/pi-mono @ 1402973: packages/mcp/src/client.ts:L38,L50,L420（切片）
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
// McpClientOptions 的 client 级覆盖
requestTimeoutMs?: number;
// L420 每请求解析顺序
timeoutMs: options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
```

Pi 侧的设计面不止等待，还有退场：`DEFAULT_CLOSE_TIMEOUT_MS = 2_000` 是 SIGTERM 等待上限，可经 `closeTimeoutMs` 覆盖；`STDIN_CLOSE_GRACE_MS = 500` 无独立覆盖，实际宽限取 `Math.min(STDIN_CLOSE_GRACE_MS, closeTimeoutMs)`。

`close()` 按「关 stdin → SIGTERM → SIGKILL」三级退出；进程组杀树的注释点名了 `npx`、`uvx` 包装器（"so wrappers like `npx` or `uvx` do not leave the server behind"）[E-06]。这组常量标定的是退场卫生，与启动方差无关。

```ts
// badlogic/pi-mono @ 1402973: packages/mcp/src/transports/stdio.ts:L7-L11（切片）
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
/** How long a server gets to exit on its own after stdin closes, before it is sent SIGTERM. */
const STDIN_CLOSE_GRACE_MS = 500;
const USE_PROCESS_GROUPS = process.platform !== "win32";
```

| 常量 | 值 | 语义 | 覆盖与夹取 |
| --- | --- | --- | --- |
| `DEFAULT_CLOSE_TIMEOUT_MS` | 2,000ms | SIGTERM 等待上限，超时后升级 SIGKILL | 经 `closeTimeoutMs` 覆盖 |
| `STDIN_CLOSE_GRACE_MS` | 500ms | 关 stdin 后 server 自主退出的宽限 | 无独立覆盖口；实际宽限 = `Math.min(STDIN_CLOSE_GRACE_MS, closeTimeoutMs)` |
| `DEFAULT_MAX_STDERR_BYTES` | 64KiB | stderr 保留上限（宿主读取诊断用） | 经 `maxStderrBytes` 覆盖 |
| `USE_PROCESS_GROUPS` | 平台开关 | 非 win32 时按进程组杀树，穿透 `npx`/`uvx` 包装器 | 平台决定，非时间参数 |

> **表 8**：Pi stdio transport 的四个常量——前两行在退出路径上、后两行是缓冲与平台开关，其中 `DEFAULT_CLOSE_TIMEOUT_MS` 与 `DEFAULT_MAX_STDERR_BYTES` 可覆盖、500ms 宽限被 `closeTimeoutMs` 从上方夹取，把整组统称为「可覆盖的默认值」会读错其中一个。

把两栈源码与两组实测并排，三个参数的标定对象就分清了：测量显示冷启动方差大、形态相关，源码显示 Codex 把这部分方差做成每 server 可调参数、把「默认值不够用怎么办」写进报错文案；Pi 的请求超时标定「单次请求等待」，initialize 的等待里含子进程自举，30s 对本文测到的约 100ms 启动等待是宽裕上界；Pi 的退出常量标定包装器退场，不在这组读数里。延迟分解的用处不在给「MCP 很慢」下结论，而在解释这些参数为什么长在各自的层上。

为什么选「可调参数」这一档？先把一个常被读错的量钉住：timeout 是失败检出的上界，不是每次启动的固定延迟。健康 server 就绪即返回，等待时间由它自己的启动时长决定；超时值只在失败路径上才变成实际等待。这改变了启动等待方案的代价结构——大超时不拖慢健康启动，它拖长的是挂死 server 的检出延迟；小超时也不节省健康启动，它抬高的是慢 server 的误杀概率。

启动等待有六个候选。按一阶期望成本记账：固定默认 ≈ 误杀率 × 重试成本 + 故障检出延迟；每 server 可调 ≈ 配置错配率 ×（误杀 + 漏检）+ 配置面维护；懒启动 ≈ P(首次使用) × 首调用冷启动 + 失败暴露延迟；自适应 ≈ 统计偏差 × 阈值抖动 + 遥测成本；全局硬总预算 ≈ 单窗抖动 × 窗口数 + 诊断信息损失；每窗口独立超时 ≈ 窗口数 × 单窗上界。

| 方案 | 成立前提 | 失效反例（本文读数支撑） | 复杂度债务 | 承担者 |
| --- | --- | --- | --- | --- |
| 固定默认值（所有 server 一个数） | server 形态分布窄，且同一部署内稳定 | 同一 N=200 下，两形态的冷启动段（spawn→首字节）p99 相差约 5 倍（37.08 对 186.46ms）：按快的设，慢的被误杀；按慢的设，挂死 server 的检出延迟在单窗口实现下等于该值；同一默认值若用于多个顺序窗口，最坏为窗口数 × 该值 | 一个全局常量与文档；改默认值要发版 | 框架作者 |
| 懒启动（首次调用时再连） | 首次调用的额外等待可被用户接受，连接失败可以晚暴露 | 首次调用要现付一整段启动（SDK 形态握手段 p50 约 102ms、p99 到 190ms 级），用户开始等结果之后才撞上连接失败；重试路径要区分「连接失败」与「调用失败」 | 首次调用的错误处理与重试路径 | 框架作者 |
| 自适应超时（按历史启动时长定阈值） | 有跨会话持久统计，同一 server 的启动分布稳定 | 首轮没有历史；两形态启动 p50 差 2.7×（35.83 / 97.88ms），同一阈值跨形态迁移必然一侧误杀、另一侧检出变慢；同配置重复运行本身就在漂移——SDK spawn p99 140.07 对 130.82ms、p95 101.52 对 108.97ms（E-20），node p99 也在 37.08~39.56ms 间走——阈值抖动首轮就出现，不必等跨形态；统计要落盘、要有失效策略 | 持久统计、调参与遥测 | 框架作者 + 遥测 |
| 全局硬总预算（整个启动段一个截止时间） | 宿主能在整段启动外包一层截止时间，且有独立诊断通道区分失败原因 | 慢窗口会吃掉共享预算：三个窗口共用 B，单窗实际可用上界被压到 B/3 量级；某一窗慢时其余窗口被饿死，失败只能报「启动超时」，三个窗口各自的失败边界被压回一条；分页列表被预算截断时，启动算成功还是失败没有统一答案 | 宿主侧包裹层与错误分类 | 框架作者 |
| 每窗口独立超时（启动三窗各自计上限） | 启动各阶段语义可独立界定，且宿主接受最坏 N× 上界（如 Codex `rmcp_client.rs:L358-L382/L1199/L1280-L1289` 三窗各计 [E-08]） | 挂死 server 最坏拖满 3× 配置值（Codex 默认 30s 下最坏约 90s）；单窗未暴露独立配置口时，慢冷启动与慢 `tools/list` 共用同一标尺 | 三处独立的 `timeout` 包装与各自错误分支 | 框架作者 |
| 默认值 + 每 server 覆盖 + 报错教调参（Codex 现行） | 部署者掌握 server 形态；默认值覆盖常见形态 | 用户误配（设小杀慢 server、设大放过挂死）；默认漂移（默认值随版本变，写死配置的用户无感）；认知负担（得先理解「启动段」才知道调什么）；挂死 server 的最坏检出延迟是 3× 配置值（三个顺序窗口各可拿满） | 配置面与报错文案的维护 | 部署者（处置权转移） |

> **表 9a**：启动等待的六个候选——失效反例锚到本文读数或机制推演（懒启动、自适应与全局硬总预算三行推演成分高于实测），整套取舍是从源码形态与读数反推的，不是仓库声明的设计意图；Codex 的现行值见前文（默认 30s、每 server 可覆盖）。

把五行代进本文读数，选型可以压缩成两道可判定的问题：其一，部署内各 server 冷启动段（spawn→首字节）p99 的跨度是否远小于本文实测的约 5×（37.08 对 186.46ms）——是，固定默认的误杀与漏检都留在安全侧；否，固定默认必然在某一侧失效。

其二，首次调用前多等一整段启动（p50 36~102ms、p99 到 190ms 级）能否被用户接受——能，懒启动可用；不能，只剩「默认 + 每 server 覆盖」或自适应。

自适应还要求同一 server 分布跨会话稳定。本文同配置重复运行的尾读数仍在漂移——SDK spawn p99 140.07 对 130.82ms，node p99 在 37.08~39.56ms 之间走——没有遥测预算的团队不宜选它。[E-11][E-20]

请求与退场是另一层，不和启动策略放在同一张表里比：它们标定的不是「等启动多久」，混在一起会把跨层比较读成安全系数（失败上界与成功延迟之比不是启动余量）。

| 层 | 参数 | 语义 | 覆盖 |
| --- | --- | --- | --- |
| Pi client 请求层 | `DEFAULT_REQUEST_TIMEOUT_MS` = 30_000 | 单个请求的等待上界；initialize 也走它，计时从请求写出前起算，子进程自举落在窗口内 | 经 `requestTimeoutMs` 做 client 级覆盖；initialize 传空选项，无逐请求覆盖 |
| Pi transport 退场层 | `DEFAULT_CLOSE_TIMEOUT_MS` = 2_000；`STDIN_CLOSE_GRACE_MS` = 500 | 关 stdin → SIGTERM → SIGKILL 的退场时间表 | 2,000ms 可经 `closeTimeoutMs` 覆盖；500ms 宽限被它夹取（细节见表 8） |
| Codex MCP 工具调用层 | `tool_timeout_sec`（每 server） | 单次 MCP `tools/call` 的等待上界；超时只让该次调用失败（进程生命周期不在该调用路径上） | 经 config.toml 每 server 配置；`effective_timeout` 传给 `client.call_tool`（`connection_manager.rs:L1544-L1599`）[E-07] |
| Codex 原生 exec_command | `completion_timeout` | 命令进程在超时或取消时终止且不可续跑 | unified_exec 的 completion_timeout 路径 [E-09] |

> **表 9b**：请求与退场层的参数——与表 9a 的启动等待策略不是同一层，不能按「谁的超时更大」横向比较；Pi 的 30s 之所以覆盖 initialize，是因为请求在子进程刚 spawn 后就写出，不是因为它被定义成启动超时。

这个方案有代价：它把「猜错一个数字」的代价从框架作者转移给部署者——转移方向成立的前提是部署者确实掌握 server 形态信息。表 9a 的 Codex 行还多走了一步：把「默认值不够用」写进报错文案，让转移在用户撞上超时的那一刻完成，而不是要求用户提前读懂文档；Pi 的选择则是把 30s 留给请求层默认值，覆盖权在调用方手里，没有启动专用旋钮。

对 Agent 宿主的开发者，这套测量还指向两个容易做错的预算点：首 token 预算与连接生命周期策略。前者是因为冷启动段在首调用路径上（本文拆分实测 spawn→首字节 36~98ms），漏算它的宿主会把「首次响应慢」误归因于模型侧——本文不测模型往返，只指出这段等待真实存在；后者是因为复用与重建的累计成本差可以用本文的摊销算式直接算出来。

两个点都能用宿主日志自查，也各有默认建议：

| 预算点 | 检测（宿主日志） | 默认建议 |
| --- | --- | --- |
| 首 token 预算 | 「server 连接建立完成」时间戳与首 token 时间戳并列，差值即被计入的握手段（冷启动 + init RTT） | 给每台 server 预留一次冷启动的余量（数十毫秒起步，复杂 server 按数百毫秒计），并保持可观测 |
| 连接生命周期 | 统计一次长会话里 server 进程的 spawn 次数：大于会话数说明有意外重建（崩溃、超时误杀、配置热重载） | 高频调用场景默认复用连接、把冷启动摊到趋近于零；低频场景无所谓 |

> **表 10**：两个预算点的检测法与默认建议——两条建议只依赖「冷启动段存在且量级远大于每调用段」的相对结论，不依赖本文绝对数字。

连接复用的隐性代价是列表快照的时效。复用把冷启动摊薄，但 server 在连接内仍可发 `notifications/tools/list_changed`（§3）；若缓存不失效，后续调用会按旧 schema 构参并报错。

正确的组合是「冷启动按连接摊薄 + 列表按通知失效」：两笔账各自维护自己的触发事件，不能把复用理解成「连上就不用再管工具集」。

## §6 所有读数只在本机本版本成立：边界清单与复算路径

本文所有读数在以下边界内成立，越界即失效。

| # | 边界 | 内容 | 证据 |
| --- | --- | --- | --- |
| 1 | 同机相对比较 | abs 数字只在 macOS arm64、node v24.19.0、30 轮的条件下成立，换机重测；相对结论（两形态的倍差、工具数不影响热调用（`call_warm`）——两形态 N=200 均已实测；`call_cold` 的跨组差已单列，并发无排队级增长）在本机两种形态上成立，跨机或跨形态需重验 | E-11、E-14 |
| 2 | 极简 server 形态 | 真实 server（带依赖树、带 I/O、带认证）的每一段都可能更高，冷启动段与列表段尤甚（真实 schema 更大）；`npx`/`uvx` 包装器解析开销未核实——缓存含 `@modelcontextprotocol/server-filesystem@2025.8.21` tarball（`npm pack --offline` 可取），但完整离线安装缺 `diff@5.2.2` 失败，真实包未能启动 | E-05 |
| 3 | 并发只覆盖事件循环式实现 | 串行化 server 的完成时间随 K 增长，本文未测 | E-04 |
| 4 | server 侧负载是本地 `setTimeout` | 不含真实 I/O；50ms 负载组的 2.35~2.56ms 差值是协议与调度开销（face rev 2），不能当作真实工具的固定开销 | E-04 |
| 5 | 工具面与就绪标记有版本记录 | rev 1 与 rev 2 有三处差异——手写版 `tools/list` 不列 `echo_sleep`、dummy 工具 schema 带 `value` 字段、SDK 版就绪标记写在装配之前；rev 2 起修正并重跑，正文数字全部来自 rev 2，rev 1 文件保留在 `results/archive-face-rev1/` 作历史 | E-11 |

> **表 11**：五条边界各自绑定证据编号——越界即失效，正文结论不当作全称命题引用。

复算路径完整开放：脚本在 `experiments/mcp-latency/`（`tiny-server.mjs`、`sdk-server.mjs`、`measure.mjs`），条件与命令在同目录 `README.md`，原始样本在 `results/*.json`。

验证本文数字只需重跑对应命令，本文刻意不给任何「生产环境预期值」——那需要真实 server 分布与真实负载。

方法论的最后一个说明是轮数选择。每组 30 轮对 p50 是充分的（§3 重复运行给出波动幅度），对 p99 只是下限样本（§2 SDK spawn p99 140.07ms 对 p50 97.88ms）。

严格的做法是按目标分位数与容差反推轮数；受单轮成本与时间约束本文取 30 轮，并在所有 p99 结论处标注边界——p50 与 p99 在本文有不同证据强度。

分位取法也影响复算：`measure.mjs:L32-L35` 用零基 `sorted[floor(p/100·n)]`，30 个样本时 p99 即最大值——按线性插值复算会对不上，本文的 p99 是尾部下限样本而非稳定估计。

harness 的扩展路径也留了口子，指向后续轮次可以补的三类形态：

1. **真实包形态**：装一个真实 MCP server（依赖树完整），量它的冷启动与列表段——本文因缓存里的 server 包依赖树不完整（缺 `diff@5.2.2`）而未做 [E-05]；
2. **HTTP/SSE 形态**：常驻 server 消掉进程冷启动，握手语义变成 HTTP 连接建立，五段框架的段边界要重画；
3. **串行化 server 形态**：给 server 加一把互斥锁，验证 §4 推算的「完成时刻随 K 线性右移」。

三类都不在本文范围内，但每一类都能用现有 harness 的骨架（phase 模式加并发模式）直接扩展——测量框架的可扩展性是把它放进仓库的原因之一：下一轮的问题（真实包地板、常驻形态、串行上界）不需要重写 harness 就能回答。

最后一条边界关于「延迟分解与首延迟的关系」。本文测的是 stdio 工具边界的段级成本，不包含模型侧的推理延迟、网络往返与宿主调度——一次「用户请求到模型开始响应」的完整首延迟是这些项之和。把本文读数放进完整链路时，正确的用法是「按段叠加」：连接策略 × 握手段 + 调用次数 × 每调用段 + 列表次数 × 列表段，再叠加模型与网络项。任何把本文读数直接当「用户感知延迟」的引用都是错的——段级测量的价值恰恰在于它能被组装进不同的链路假设，而非替读者预设一种。

## 总结与重点回溯

回到开头的口径问题：为什么「每调用一点开销」的估算错得厉害。因为它把五段压成了一段，而五段里最大的一段（进程冷启动，spawn→首字节 35.83~97.88ms p50 且随形态差 2.7 倍，其中约 95% 来自 SDK/zod 模块导入）恰好不在任何「调用」里——它在连接建立时一次性付清，付多少取决于 server 是什么；拆分口径还显示 initialize 往返只占握手的 2%~4%，超时预算应几乎全部留给冷启动段。

实测把另外两个直觉也修正了：工具数量只推高列表 payload（两形态 N 20→200，单调用 RTT 不动、payload ×9.5 左右），并发加到 16 倍只多付 0.37ms（0.7%，无排队级增长）。

源码形态与读数相容：Codex 启动超时每 server 可调、报错带调参指引；Pi client 层 30s 为逐请求上界（initialize 也走它），transport 三级常量管包装器退场卫生。脚本与样本全开放于 `experiments/mcp-latency/`。

留给读者的操作动作收敛为三个：

1. **选型时**：把候选 server 的「依赖闭包」与「是否常驻」列入评估维度——前者是本文 2.7 倍差的主要来源（三档诊断里模块导入约占 95%），后者决定冷启动是否可摊销；
2. **配置时**：给慢启动的 server 显式设 `startup_timeout_sec`（Codex）；Pi 侧没有启动旋钮，慢 server 只能靠调高 `requestTimeoutMs`（client 级）或拆 client 分档，别把 `closeTimeoutMs` 当启动参数——它是退场上限；
3. **估算时**：按「连接策略 × 握手段 + 调用次数 × 热调用 + 列表次数 × 列表段」的三笔账出数，并写明每笔的触发模型。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 延迟五段拆解，冷启动是地板（spawn→首字节 35.83 / 97.88ms p50，init RTT 0.66 / 3.89ms，形态相关；2.7 倍差约 95% 来自模块导入） | 同机同版本；真实 server 地板更高；包装器开销未核实；模块导入份额只对这一套依赖树成立 | §1、§2 | 图 1 / 表 1、表 2、表 3、表 4 / E-11、E-14、E-19 |
| 工具数量只推高列表 payload（两形态 ×9.5 左右）；热调用（`call_warm`）不变，列表 RTT 的随动是处理栈属性（node ×2、SDK 落在噪声内） | 两种被测形态成立；token 注入成本是相邻账，不展开 | §3 | 图 2 / 表 2、表 5 / E-11、E-12 |
| 串行估成本是实现相关假设：无串行化实现上 16× 并发只多付 0.37ms（0.7%） | 只覆盖事件循环式并发；串行化 server 未测；尾部随 K 抖动；SDK K=1 偏高 3.0~3.2ms 两次运行同向，固定顺序下与首组位置共线 | §4 | 图 3 / 表 2、表 7 / E-04、E-20 |
| 两个宿主的参数分层标定不同变量：Codex startup_timeout_sec 回应启动段等待（每 server 可调、报错自带指引；同一值用于三个顺序窗口——进程创建 L358-L382、initialize L1199、首次列表 L1280-L1289，最坏约 3× 配置值）；Pi client 逐请求 30s（initialize 也走它、只能 client 级覆盖）回应请求等待，transport 三级退出常量回应包装器退场卫生（npx/uvx 不留守孤儿） | 源码为两仓库当前实现；与实测的因果解读是本文推断，非仓库声明；Pi 的退出常量不在本文测量范围 | §5 | 表 8、表 8b、表 9a、表 9b / E-06、E-07、E-08、E-09、E-18 |
| 同机相对比较，样本与命令全开放可复算 | 换机换版本换形态重测；不给生产预期值 | §6 | 表 1 / E-05、E-14 |

> **表 12**：五行判据各自绑定成立前提、正文位置与证据编号——引用前先看「成立前提 / 失效边界」列：前提不成立的行整行作废，正文结论不当作全称命题引用。

> 证据编号 E-01…E-20 对应 `evidence-manifest.md` 的条目；测量脚本、条件与原始样本在 `experiments/mcp-latency/`（README.md 含复现命令），出处 commit 与检索日期见该文件。

## 参考资料

- [E-01] `experiments/mcp-latency/results/node-n20-r30.json`（2026-11-30，30 轮；face rev 1 历史文件）——node 最小形态 N=20 全量读数；仅作历史对照，正文定量结论以 E-11 的 rev 2 文件为准。
- [E-02] `experiments/mcp-latency/results/node-n200-r30.json`（2026-11-30，30 轮；face rev 1 历史文件）——工具数 200 组读数；仅作历史对照。
- [E-03] `experiments/mcp-latency/results/sdk-n20-r30.json`（2026-11-30，30 轮；face rev 1 历史文件）——官方 SDK（1.32.2）形态读数；仅作历史对照。
- [E-04] `experiments/mcp-latency/results/node-n20-conc1-r30.json`、`results/sdk-n20-conc1-r30.json`（2026-11-30，face rev 2）——K=1/4/16 并发完成时刻分布；同配置重复运行与尾读数见 E-20。
- [E-05] `~/.npm/_cacache` 索引检索记录（2026-11-30）——缓存含 `@modelcontextprotocol/server-filesystem@2025.8.21` 的 tarball（`npm pack --offline` 可取），但完整离线安装缺 `diff@5.2.2` 失败；依赖树完整的真实包未能启动，`npx`/`uvx` 包装器开销标「未能核实」。
- [E-06] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/mcp/src/transports/stdio.ts:L7-L11,L31,L152-L179,L211`——退出常量、三级退出、进程组杀树；L174 为 `Math.min(STDIN_CLOSE_GRACE_MS, closeTimeoutMs)` 夹取，L211 以 `maxStderrBytes` 覆盖 stderr 缓冲（L31 为 `npx`/`uvx` 不留守孤儿的注释）。
- [E-07] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/config/src/mcp_types.rs:L275,L281,L285`——`startup_timeout_sec` / `tool_timeout_sec` 每 server 配置项；L275 为字段注释原文 "Startup timeout in seconds for initializing MCP server & initially listing tools."。
- [E-08] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/codex-mcp/src/rmcp_client.rs:L124,L342-L345,L358-L382,L1199,L1280-L1289` 与 `codex-rs/codex-mcp/src/connection_manager/startup.rs:L17,L134-L140`——运行时回退在 `rmcp_client.rs:L342-L345`（`.unwrap_or(DEFAULT_STARTUP_TIMEOUT)`，常量 L124 为 `Duration::from_secs(30)`）；同一值依次用于三个顺序窗口：进程创建/客户端装配 `tokio::time::timeout(startup_timeout, make_rmcp_client(...))`（L358-L382，失败文案 "MCP client startup timed out after …"）、initialize（L1199）、首次 `tools/list`（L1280-L1289，含缓存竞速 sleep），完整启动路径最坏约 3× 配置值。`startup.rs:L134-L140` 是 `mcp_init_error_display` 的报错分支，`.unwrap_or` 只用于把秒数填进消息，不是运行时回退。
- [E-09] openai/codex @ `42248f5ef988883cebce298c2279ce22cb536726`，`codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs:L227-L229,L281`——超时终止不可续跑的契约原文。
- [E-10] MCP Tools 规范（2025-11-25），`https://modelcontextprotocol.io/specification/2025-11-25/server/tools`，List Changed Notification 节（核查日期 2026-11-30）——"When the list of available tools changes, servers that declared the `listChanged` capability SHOULD send a notification:"，方法全称 `notifications/tools/list_changed`。
- [E-11] `experiments/mcp-latency/results/node-n20-split-r30.json`、`node-n200-split-r30.json`、`sdk-n20-split-r30.json`（2026-11-30）、`sdk-n200-split-r30.json`（2026-12-01 补测；四条均 `--split` 拆分口径，face rev 2：就绪标记 + spawn→首字节 / init RTT 分开报）——冷启动与 initialize 往返的独立读数、两形态 N=20/200 的工具数量对照；口径与标记见同目录 README.md。
- [E-12] `experiments/mcp-latency/results/node-n20-split-r30.json`、`node-n20-split-rep-r30.json` 与 `node-n20-conc1-r30.json` 的 phase 段（2026-11-30，face rev 2）——重复性对照：spawn p50 35.83 / 35.34 / 34.87ms，handshake 36.54 / 35.92 / 35.51ms，tools_list 0.12 / 0.11 / 0.11ms，call_warm 1.41 / 1.40 / 1.42ms，call_50ms 52.35 / 52.34 / 52.31ms；SDK 两次运行 spawn 97.88 / 96.75ms、tools_list 3.53 / 2.62ms、call_cold 1.50 / 2.42ms。
- [E-13] `experiments/mcp-latency/package-lock.json`（2026-11-30 安装）——`packages` 字段除根包外 95 个条目：`@modelcontextprotocol/sdk` 1.32.2 与 zod 3.25.76 的完整依赖闭包；`tiny-server.mjs` 零第三方依赖。
- [E-14] `experiments/mcp-latency/results/env-2026-11-30.json`（2026-11-30）——环境快照：darwin/arm64、Darwin 27.2.0、Apple M1 Pro、node v24.19.0、SDK 1.32.2、zod 3.25.76。
- [E-15] JSON-RPC 2.0 Specification（`https://www.jsonrpc.org/specification`，Retrieved: 2026-11-30），Response Object 节——"It MUST be the same as the value of the id member in the Request Object."；客户端按 `id` 配对响应，响应顺序不影响配对。
- [E-16] `@modelcontextprotocol/sdk@1.32.2`，`node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js:L259-L270`——SDK `McpServer` 的 `_oninitialize` 处理：协议版本协商、记录客户端能力、返回 `capabilities` 与 `serverInfo`；§2 的 SDK init RTT（3.89ms）即这段处理的往返成本。
- [E-17] `experiments/mcp-latency/measure.mjs:L141`（`for (const K of [1, 4, 16])`）与同目录 `README.md` 并发口径节——并发组在同一进程内按 K=1→4→16 固定顺序连跑，K=1 是首组；§4 对 SDK K=1 偏高 3.0ms 的「首组效应」解释以此为锚（计数与顺序可直接从脚本复核）。
- [E-18] badlogic/pi-mono @ `1402973a9dbe8c627341e04c9744c54953e285ca`，`packages/mcp/src/client.ts:L38,L39,L50,L220,L296-L300,L366-L375,L420,L439-L441,L553-L558`——client 层请求超时：`DEFAULT_REQUEST_TIMEOUT_MS = 30_000`，`requestTimeoutMs?: number` 为 client 级覆盖，initialize 走 `requestInternal` 且 connect 传入空选项（只能用 client 级默认值），每请求解析顺序 `options.timeoutMs ?? this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS`；`listTools` 走 `listAll` 分页（L296-L300），每页各走一次 `requestInternal` 并各自 `armTimeout`，循环上限 `MAX_LIST_PAGES = 1_000`（L39,L366-L375）；`armTimeout`（L439）在 `transport.send`（L441）之前调用，计时从请求写出前起算，子进程自举落在窗口内；超时错误为 `"Request timed out"`（L553-L558），不指向启动参数；与 transport 退场常量（E-06）分层。
- [E-19] `experiments/mcp-latency/module-split.mjs` 与 `results/startup-split-2026-12-01.json`（2026-12-01，每档 30 轮）——启动段三档诊断 p50：baseline 30.30ms、imports 90.63ms、full-20 95.25ms、full-200 95.00ms、tiny-20 31.83ms、tiny-200 32.04ms；SDK 与手写形态 63.4ms 差额 = 模块导入 60.3ms + 构造/注册/transport 4.6ms − 手写版自身 1.5ms（60.33 + 4.62 − 1.53 = 63.42ms），三项闭合；同会话内份额诊断，绝对值不与 `results/*-split-r30.json` 逐毫秒对比。
- [E-20] `experiments/mcp-latency/results/node-n20-conc1-crep-r30.json`、`results/sdk-n20-conc1-crep-r30.json`（2026-12-01，`--concurrency 1 --tag crep`，同配置独立重复；工具面 rev 2）——并发完成时刻 p50：node K=1/4/16 52.40 / 52.41 / 52.60（p99 52.60 / 52.54 / 55.43），SDK 54.79 / 51.61 / 53.25（p99 55.77 / 53.21 / 54.51）；SDK K=1 偏高 3.18ms 与主运行 3.00ms 同向，node K=16 的 p99 55.43ms 与主运行 55.89ms 同向。phase 段 spawn：node p50 34.62 / p95 36.62 / p99 39.56ms，SDK p50 98.02 / p95 108.97 / p99 130.82ms——同配置跨运行尾读数漂移的证据。

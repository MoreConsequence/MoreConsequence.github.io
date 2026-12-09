---
title: "goroutine 泄漏不是内存泄漏，一张 goroutine profile 的读法"
description: "内存泄漏排查用 heap 视图，goroutine 泄漏用 goroutine 视图——两把尺子量两种病。仓库内 Go 1.25.1 probe 固定启动 3×300 个阻塞 goroutine，profile 按 leakOnSend、leakOnReceive、leakOnSelect 三组各计 300，并记录 heap 与 stack 账；本文教你 debug=1 原始栈与 -top/-traces 三种读法，以及四种生产模式。"
publishedAt: "2026-08-11"
updatedAt: "2026-12-08"
tags: ["Go", "并发", "性能优化"]
draft: false
featured: false
series: "Go 的设计边界"
---

**TL;DR：** goroutine 泄漏和内存泄漏是两种病，heap 不是唯一裁判。内存泄漏看 `heap` 视图的 Alloc 差值，goroutine 泄漏看 `goroutine` 视图的总数、分组与栈。

仓库内 Go 1.25.1 probe 固定启动 3×300 个阻塞 goroutine，`goroutine` profile 按 `leakOnSend`、`leakOnReceive`、`leakOnSelect` 各计 300，并同时记录 `heap_alloc` 与 `stack_inuse`。定位命令是 `go tool pprof -top` 看聚合热点，`-traces` 或 `debug=1` 看卡死在哪一行。

生产模式包括 chan 发送阻塞、chan 接收阻塞、select 无取消分支，以及未释放的 ticker 与后台任务。

## 前言

内存曲线平稳、GC 正常，并不等于 goroutine 没有泄漏。这类故障的早期信号往往只是 goroutine 数稳步上涨，而不是 heap 曲线抬头；等 OOM 或文件描述符耗尽出现时，泄漏已经持续了很久。

本文把 heap 视图与 goroutine 视图分开，用仓库内固定形状的实验说明两把尺子各自能回答什么，再落到三种 profile 读法与四类生产阻塞模式。

> **核心命题卡**
> - **核心问题**：内存指标平稳时，如何证明 goroutine 在泄漏，并把它定位到具体源码行。
> - **核心判断**：goroutine profile 中按等待形状与源码位置分组的计数，才是泄漏的直接证据；heap 账只是辅助。
> - **适用边界**：覆盖 channel 发送与接收、select 无取消分支、ticker 与后台任务；单轮 `heap_alloc` 或 `stack_inuse` 不外推为“完全隐形”。
> - **跳读索引**：直觉纠偏 → §1；实验输出 → §2；三种读法 → §3；生产模式 → §4；增量流程 → §5；判据反查 → 总结

---

![Goroutine 泄漏排查：pprof 堆栈分析、阻塞点定位与 context 级联取消](../../../public/images/go-goroutine-leak-pprof-stack.svg)

> **图 1**：goroutine profile 按等待形状与源码行分组，heap 视图无法替代这条证据链。

## §1 内存没涨不等于没有 goroutine 泄漏

上一篇文章（[Go 内存泄漏与 pprof 的账本](/writing/go-memory-leak-pprof)）里，goroutine 只是“三张账”里的一张。这次把它单独拎出来，因为它在实践里被误诊得最多：**服务内存曲线平稳、GC 正常，但 goroutine 数稳步上涨**，直到某个凌晨 OOM 或文件描述符耗尽。

原因在于 goroutine 的成本结构。阻塞在 channel 上的 goroutine 可能主要体现为 runtime 栈、调度元数据和它持有的引用，不一定像业务 `make([]byte, ...)` 那样在 heap profile 里归因到泄漏函数。数字还受 Go 版本、栈增长、profile 采样和 goroutine 所持对象影响。

每个卡死的 goroutine 背后都是一个**永远不完成的逻辑**：连接没释放、任务没结束、资源没人收。OOM 可能是晚期症状，也可能先表现为调度、文件描述符或下游资源耗尽。

## §2 同一批泄漏，用两把尺子量出两种结果

仓库内的 `experiments/go-goroutine-leak-pprof/main.go` 不依赖 HTTP 服务：每种阻塞形状固定启动 300 个 goroutine，等待它们都进入阻塞点，再读取 `runtime.NumGoroutine`、`runtime.MemStats` 和 `pprof.Lookup("goroutine")`。命令：

```bash
cd experiments
# 不变量：三种等待形状计数相等，leaked = 3 × per-kind
go run ./go-goroutine-leak-pprof -per-kind 300
```

本机 Go 1.25.1 的稳定部分输出为：

```text
go=go1.25.1 per_kind=300 leaked=900 goroutines=901 heap_alloc=677952 stack_inuse=2359296
profile_group=main.leakOnSend count=300 source_line=14
profile_group=main.leakOnReceive count=300 source_line=19
profile_group=main.leakOnSelect count=300 source_line=24
```

这里最重要的不是 `heap_alloc` 或 `stack_inuse` 的单次字节数，而是 profile 把 900 个阻塞 goroutine 按**等待形状和源码位置**分成三组。脚本故意不把 `heap_alloc` 写成“差值 0”：栈、调度元数据、channel 和 profile 采样会随版本和运行状态变化。

heap 视图是辅助账，不是 goroutine 泄漏的替代指标。完整 raw 与环境记录在 `evidence/go-goroutine-leak-pprof/2026-08-17-local/`。

## §3 -top、-traces、debug=1 的证据粒度不同

| 命令 | 回答的问题 | 该命令能提供的证据 |
|---|---|---|
| `go tool pprof -top goroutine.prof` | 哪个函数名下积累最多 | 聚合热点；`gopark` 常在 flat 层出现，需继续看 cum/调用者 |
| `go tool pprof -traces goroutine.prof` | 每组 goroutine 的完整调用链 | 从 `gopark` 下钻到 `chansend`/`chanrecv`/你的函数 |
| `curl :6060/debug/pprof/goroutine?debug=1` | 逐组原始栈 + 行号 | 分组计数、等待位置和源码行；适合在线快速确认 |

> **表 1**：-top、-traces 与 debug=1 的证据粒度不同，在线快速确认与离线下钻应配合使用。

`-top` 的用法有一个细节：goroutine profile 的“flat”在 `runtime.gopark` 上（100%），**你要看的是 cum 列的下钻**——`-top` 默认 8 行不够就 `-nodecount`，或直接 `-traces` 看全栈。`debug=1` 适合在线看：不带文件，一行 curl 出分组和行号。

抓取命令（两次采样算增量，和 heap 的做法一样；需要服务暴露 pprof）：

```bash
# 不变量：两帧间隔固定 10s，-base 只保留 g2 相对 g1 的新增分组
curl -s localhost:6060/debug/pprof/goroutine > /tmp/g1.prof && sleep 10
curl -s localhost:6060/debug/pprof/goroutine > /tmp/g2.prof
go tool pprof -base /tmp/g1.prof -top /tmp/g2.prof   # 增量：这 10 秒新长的都归谁
```

![pprof 协程泄漏排查工作流：debug/pprof/goroutine?debug=2 堆栈特征分析](../../../public/images/pprof-goroutine-stack-dump-analysis.svg)

> **图 2**：从 debug=2 原始栈下钻到业务代码行，才能确认泄漏发生在哪个阻塞点。

## §4 四类阻塞模式的栈特征决定修复方向

goroutine 泄漏的生产模式就那么几类，栈特征通常可以直接辨认：

| 模式 | 栈特征 | 修复方向 |
|---|---|---|
| chan 发送阻塞 | `chansend` → 你的函数 → `ch <- x` 行 | 加超时（`select` + `time.After`）或保证消费方存在 |
| chan 接收阻塞 | `chanrecv` → 你的函数 → `<-ch` 行 | 谁生产谁负责关闭；`context` 取消时退出 |
| select 全阻塞 | `selectgo` → 全是永不触发的 case | 至少一个 case 可取消（`ctx.Done()`） |
| `time.Ticker` 未 Stop | `time.Sleep` / `runtime.timerproc` | 不用的 Ticker 立即 `Stop()`，`time.After` 用 `select` 包 |

> **表 2**：四类阻塞模式在栈特征上的差异，决定修复应补消费者、超时还是 context 取消。

判别的关键不是“看到 gopark”，而是**读栈里你自己那一层**：卡在哪个 channel、哪一行，那个 channel 的配对端在哪。修复的本质都是同一句话：**阻塞的 goroutine 必须能被人为结束**——要么有消费者、要么有超时、要么能被 context 取消。

## §5 两帧增量对比才能滤掉常驻噪音

1. **两次采样算增量**：`curl` 抓 `g1.prof`，等 5-10 秒后抓 `g2.prof`，`go tool pprof -base g1.prof -top g2.prof`——只看新长的，忽略常驻（HTTP server、GC 等）；
2. **确认总数在涨**：`debug=1` 第一行 `goroutine profile: total N`，隔几秒再看一次；
3. **`-traces` 找到新增分组的栈**：新分组名 = 泄漏现场，`main.go:17` 就是卡死的行；
4. **按上表对号入座修**：加超时 / 补关闭 / 接 context；
5. **验证**：修完重启，再抓两次，增量应该归零。

常驻 goroutine 是正常噪音（HTTP server 的 `Accept`、pprof 自身、`runtime` 内部），`-base` 增量法自动把它们滤掉——这是为什么一定要用两帧对比，而不是看单帧总数。

## 总结与重点回溯

goroutine 泄漏与内存泄漏是两种病，尺子不能混用。heap 账平稳不能替代 goroutine profile，profile 里不断增长的等待组才是直接证据。排查路径固定为“两帧增量 + goroutine 视图”：`-top` 定位聚合热点、`-traces` 读栈、`debug=1` 在线看行号，然后按四种生产模式对号修。

写代码时的防线只有一句话：**每个 goroutine 都要能被结束**——消费者、超时、context，至少有一个。

下一步可做的事：先运行 `experiments/go-goroutine-leak-pprof` 观察三种等待组，再拿线上最可疑的服务抓两帧 goroutine profile 做增量对比；把生产代码里所有裸 `<-ch`、`ch <- x` 和 `select`（没有 `ctx.Done()` case 的）过一遍，逐处回答“它怎么被结束”。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| goroutine 泄漏以 goroutine profile 为直接证据 | heap 曲线平稳不构成反证；单轮内存数字不可外推 | §1 / §3 | 图 1、表 1 |
| 分组计数与源码行用于定位泄漏现场 | 需两帧增量对比，常驻 goroutine 属于正常噪音 | §2 / §5 | 实验输出、图 2 |
| 阻塞 goroutine 必须可被结束 | 消费者、超时、context 至少具备其一 | §4 | 表 2 |

> **表 3**：三条判据分别对应证据、定位与修复，离开任一环都会把泄漏留到下一次发布。

## 参考资料

1. Go 官方 pprof 文档（goroutine 视图与四种 profile）—— https://pkg.go.dev/runtime/pprof
2. Go 官方调试指南（pprof 一节含 goroutine）—— https://go.dev/doc/diagnostics
3. 前作：[Go 内存泄漏与 pprof 的账本](/writing/go-memory-leak-pprof)、[Go GC 时间账本](/writing/go-gc-gctrace-account)、[Go 调度器的三张表](/writing/go-scheduler-gmp-preemption)

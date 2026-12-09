---
title: "mallocgc 解剖 约 12ns 的小对象、约 85ns 的 256B 分配与约 733ns 的并发大对象"
description: "Go 的分配成本随对象大小和并发路径分化：仓库内 Go 1.25.1 benchmark 以固定 byte slice 对照 16B/32B/256B/4096B，单线程一次运行分别为 11.93ns、14.09ns、84.77ns、479.4ns；8 P 并发下 256B/4096B 为 89.15ns/732.5ns。数字绑定输入、CPU 和 benchmark，不是 mallocgc 的跨机器常数。"
publishedAt: "2026-08-14"
updatedAt: "2026-08-17"
tags: ["Go", "内存", "性能优化"]
draft: false
featured: false
series: "Go 的设计边界"
---

**TL;DR：** Go 的分配不是“一次 malloc”，而是一条按大小分流的流水线。当前 benchmark 用固定 byte slice 对照 16B/32B/256B/4096B，单线程一次输出为 **11.93ns/14.09ns/84.77ns/479.4ns**；8 P 并发下 256B/4096B 为 **89.15ns/732.5ns**。

这些数字只属于 Go 1.25.1、Darwin arm64、Apple M1 Pro、`-cpu=8` 和当前 benchmark。它们用来观察 size class、清零和共享路径的方向，不是跨机器常数；复用的动机还要看 GC 压力、生命周期和峰值内存，不是看到一个 `ns/op` 就上池。

## 前言

Go 的分配器常被简化成“一次 malloc”，但真实路径是一条按对象大小分流的多级缓存流水线。小对象走 P 本地的 mcache，只有缓存不足时才进入 mcentral 与 mheap 的共享路径；理解成本分化，比记住单一 ns 数字更重要。

本文先用源码建立三层结构与 tiny allocator 的机制模型，再用仓库内 Go 1.25.1 benchmark 观察 16B 到 4096B 的成本方向。所有数字都绑定当前机器与输入，用来定位 size class、清零和并发共享路径的边界，不充当跨机器常数。

> **核心命题卡**
> - **核心问题**：mallocgc 的分配成本为何随对象大小与并发路径分化，而不是一个可外推的常数。
> - **核心判断**：绝大多数分配由每 P 私有的 mcache 无锁完成；成本跳变来自 size class、清零与跨 P 共享路径，而不是单一全局锁。
> - **适用边界**：结论基于 Go 1.25.1、Darwin arm64、Apple M1 Pro 与仓库 benchmark 输入；不能外推为其他版本、平台或生产负载的绝对延迟。
> - **跳读索引**：三层结构 → §1；大小成本 → §2；tiny allocator → §3；并发画像 → §4；生产判断 → §5；总结反查 → 文末

![Go 内存分配器 TCMalloc 架构：mcache (P 本地无锁) ──► mcentral (跨 P 分级全局) ──► mheap (页堆)](../../../public/images/go-tcmalloc-mcache-mcentral-mheap.svg)

> **图 1**：mcache、mcentral、mheap 三级结构把无锁路径与共享路径分开，构成分配成本的第一个分界点。

## §1 每 P 一份 mcache 让绝大多数分配不必碰锁

Go 的分配器是经典的多级缓存设计（Go 1.25.1 源码）：

```go
// 不变量：每个 P 独占一个 mcache，size class 索引只在本 P 内切换，不跨 P 共享锁。
type mcache struct {  // 每个 P 一个，无锁
	alloc [numSpanClasses]*mspan // 按 size class 索引的空闲 span
	tiny       uintptr   // tiny allocator 当前块
	tinyoffset uintptr
	// ...
}

// 不变量：mcentral 按 size class 全局唯一，跨 P 借还 span 必须持锁。
type mcentral struct {
	partial [2]spanSet
	full    [2]spanSet
}

// 不变量：mheap 全局唯一，只负责页级分配，不直接服务单对象请求。
type mheap struct {
	arenas []*heapArena
	// ...
}
```

分配路径只有一条主线：**mallocgc(size) → 查 size class → mcache 找 span → 有空闲直接切一块（无锁）→ 没有则向 mcentral 借 span（锁）→ 再没有向 mheap 要页（更重的锁 + 可能 syscall）**。绝大多数分配止于第一步：每个 P 有自己的 `mcache`，两个 goroutine 在不同 P 上分配时不会碰到同一把锁。

size class 共 67 档，从 8B 到 32KB（8, 16, 24, 32, 48, 64, 80, ... 每档 8B 起的碎粒度），对象按向上取整落档。落到 32KB 以上的对象跳过 size class，直接向 mheap 申请整页。

## §2 分配成本随对象大小跳变，不随字节线性增长

本机实测（Go 1.25.1，Darwin arm64，Apple M1 Pro，`-cpu=8`；单线程表格使用同一 benchmark 的并发参数但每次只有一个 worker）：

| 对象大小 | ns/op | 路径 |
|---|---|---|
| 16B byte slice | **11.93** | 小对象路径 |
| 32B byte slice | 14.09 | mcache size class |
| 256B byte slice | 84.77 | mcache + 清零 |
| 4096B byte slice | **479.4** | 更大的 span/清零路径 |

> **表 1**：同一 benchmark 下 16B 到 4096B 的 ns/op 并非线性增长，size class 与清零路径共同抬升成本。

这组输入显示大小增加会同时提高清零和分配路径成本，但不能仅凭 `ns/op` 断言每个 size class 都必然走同一把锁。尤其是 byte slice 的 benchmark 不能直接证明“两个 int64 一定由 tiny allocator 合并”；要验证 tiny 复用，需要另写对象生命周期和逃逸受控的实验。完整 raw 与限制见 evidence snapshot。

## §3 16B 以内对象由 tiny allocator 合并进同一块

Go 对 ≤16B 的对象有个专门的合并机制（malloc.go:1173）。

```go
// 不变量：off+size 必须落在 maxTinySize 内；越界即换新 tiny 块，旧块不再追加。
if off+size <= maxTinySize && c.tiny != 0 {
	// The object fits into existing tiny block.
	x := unsafe.Pointer(c.tiny + off)
	c.tinyoffset = off + size
	...
	return x, 0
}
```

多个小对象（比如两个 `int64` 字段的结构体、各种小 flag）可能被依次塞进同一个 tiny block，**一次底层分配服务多个对象**。好处不只是省分配次数：这些对象在内存里彼此相邻，GC 扫描和 cache 局部性可能更好。

代价是它们共享同一块内存的分配周期——tiny 块里任何一个对象活着，整块都活着，所以对象生命周期差异大会放大驻留。本文的 byte-slice benchmark 没有单独证明某个结构体一定走 tiny 合并；要量化驻留放大，必须另写对象生命周期和逃逸受控的实验。

![Tiny 分配器微小对象合并打包：16 字节块内 offset 位移与 0 碎片](../../../public/images/tiny-allocator-sub-16-byte-packing.svg)

> **图 2**：tiny allocator 在 16 字节块内用 offset 依次打包小对象，一次底层分配服务多个对象。

## §4 并发分配下大对象的成本增幅更明显

多线程并发分配（同一进程，ns/op）：

| 并发 worker | 256B 对象 | 4096B 对象 |
|---|---|---|
| 1 | 84.77 | 479.4 |
| 8 | **89.15** | **732.5** |

> **表 2**：8 worker 并发只显著抬高 4096B 对象的成本，256B 的本地缓存路径基本保持稳定。

并发 benchmark 只比较 1 worker 与 8 worker，不能外推“几百线程也不涨”。256B 从 84.77ns 到 89.15ns，4096B 从 479.4ns 到 732.5ns；这是当前机器和 `RunParallel` 输入下的观察。大对象增幅更明显，但具体归因仍要结合 runtime 源码、分配大小、GC 与 profile，不能只凭两行数字断言某个全局锁是唯一原因。

## §5 分配便宜不构成写对象池的理由

| 场景 | 选择 | 依据 |
|---|---|---|
| 热路径小对象（≤256B） | 直接分配作为基线 | 当前输入约 12–85ns；先看 GC 与生命周期 |
| 热路径大对象（≥4KB） | 比较复用/预分配 | 当前输入 479.4ns，8 worker 为 732.5ns |
| 并发大对象 | 先做同语义 `RunParallel`/服务压测 | 当前样本显示增幅，但不能直接归因单一锁 |
| 生命周期短的小对象群 | 直接分配作为基线 | 先用 escape analysis 和 profile 证明池有收益 |
| 生命周期长的缓存 | sync.Pool | 见本系列《sync.Pool》篇 |

> **表 3**：是否池化应由 GC、峰值内存与复用率共同决定，单一 ns/op 不足以支撑生产选择。

一个反复出现的误判是“分配贵，所以我要写对象池”。当前 256B/4096B benchmark 只是候选信号；是否池化要同时测 `allocs/op`、GC pause、峰值 HeapAlloc、对象复用率和竞争。对象池可能降低分配压力，也可能延长对象生命周期、增加清理复杂度或把内存峰值推高。没有同语义 pool 对照和业务 profile，不能从单一 `ns/op` 得出生产选择。

## 总结与重点回溯

Go 的分配成本至少受对象大小、清零、逃逸、GC 和并发路径共同影响。当前 byte-slice benchmark 在 16B/32B/256B/4096B 上得到 11.93/14.09/84.77/479.4ns，8 worker 的 256B/4096B 为 89.15/732.5ns。三层结构（mcache/mcentral/mheap）解释了为什么需要看 size class 与 P 局部性，但数字不能替代 profile。

生产判断应是：**先用直接分配建立基线，再用同语义复用实验和 GC/峰值指标决定是否池化**。下一步可运行仓库 benchmark，在目标服务上用 `pprof alloc_space` 找候选点；对每个候选记录 GC、峰值 HeapAlloc、`allocs/op` 和竞争，确认预分配 buffer 或池改善了业务指标。原始记录在 `evidence/go-mallocgc-allocator/2026-08-17-local/`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 小对象分配走每 P 私有 mcache | 对象 ≤32KB 且落入 size class；更大对象直接向 mheap 申请 | §1 | 图 1 |
| 分配成本随大小跳变而非线性 | 仅限当前 Go 1.25.1、M1 Pro 与固定 byte slice benchmark | §2 | 表 1 |
| tiny allocator 合并 ≤16B 对象 | 块内空间足够且生命周期相近；生命周期差异大会放大驻留 | §3 | 图 2 / malloc.go:1173 |
| 并发下大对象成本增幅更明显 | 当前 1 与 8 worker 样本；不能外推数百线程或归因单一锁 | §4 | 表 2 |
| 池化需以 profile 与 GC 指标为前提 | 单一 ns/op 不足以证明复用收益 | §5 | 表 3 |

> **表 4**：各节核心判据及成立边界，可按正文位置与图表编号反查证据。

## 参考资料

1. Go 源码 `runtime/mcache.go`、`runtime/mcentral.go`、`runtime/mheap.go`、`runtime/malloc.go`（tiny allocator malloc.go:1173）—— Go 1.25.1 本机源码
2. Go 官方文档《runtime/mem》与《Go 内存模型》—— https://go.dev/doc/faq
3. 前作：[Go GC 时间账本](/writing/go-gc-gctrace-account)、[string ↔ []byte：零拷贝的边界](/writing/go-string-byte-conversion)

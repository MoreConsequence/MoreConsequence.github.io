---
title: "benchmark 的七宗罪——死代码、逃逸与采样 profile 的错觉"
description: "性能 benchmark 最容易错的不是小数点，而是被测工作本身：编译器可能消掉无效循环，sink 会改变逃逸，pprof 的采样估计不能替代 B/op，并发 b.N 分配与阻塞 benchtime 也会改变实验语义。本文把七类翻车模式改写成可执行的检查清单，并绑定当前 Go benchmark 的命令边界。"
publishedAt: "2026-08-15"
updatedAt: "2026-12-08"
tags: ["Go", "性能测试", "工具链"]
draft: false
featured: false
series: "Go 的设计边界"
---

**TL;DR：** benchmark 的第一道门不是数字好看，而是确认被测工作真的发生：**七宗罪**——① 死代码消除；② sink 改变逃逸；③ `alloc_space` 是采样估计，不是单次 `B/op`；④ 并发 bench 错分 `b.N`；⑤ 阻塞操作与 `-benchtime=Nx` 相乘；⑥ `GOMAXPROCS` 改变调度路径；⑦ 结果不消费导致循环提升。数字统一绑定输入、`-cpu`、`-benchmem` 与 raw，历史样张不作基线。

## 前言

benchmark 的第一道质量门不是数字是否顺眼，而是被测工作是否真的发生。编译器会删掉无效循环，sink 会改变逃逸结论，采样 profile 会把累计估计写成热点故事，并发与超时参数又会重写迭代语义。

本文把七类翻车模式按“先证明工作发生，再对齐统计口径”的顺序拆开，每一节给出特征与可执行检查项。所有数字与代码路径都绑定当前 checkout 和带 raw 的 evidence，不把旧样张当作当前基线。

> **核心命题卡**
> - **核心问题**：benchmark 数字何时可信，如何确认被测工作真实发生且统计口径一致？
> - **核心判断**：七类翻车模式都源于同一件事——benchmark 也是程序，编译器、采样器与调度器都会改写它的语义；先证明工作发生，再谈数字。
> - **适用边界**：Go `testing.B` 与 `go test -bench` 的本地或 CI 对照；不覆盖生产环境压测，也不替代跨版本性能回归网关。
> - **跳读索引**：死代码消除 → §1；逃逸干扰 → §2；采样口径 → §3；并发整除 → §4；benchtime → §5；GOMAXPROCS → §6；循环提升 → §7；判据总表 → 总结。

---

![Go 基准测试七大陷阱：编译器死代码消除 (DCE)、内联优化与全局变量逃逸](../../../public/images/go-benchmark-compiler-dce-escape.svg)

> **图 1**：编译器可能把无效循环、常量构造乃至调用一并消除，使 benchmark 测到的是循环控制而不是目标工作。

## §1 数字越快越要怀疑死代码消除

编译器一旦能证明循环结果不影响可观察状态，就可能删掉整个循环、常量构造甚至调用。一个“0 alloc、不到 1ns”的 benchmark 因此可能只是在测循环控制，不能拿来说明装箱、转换或函数调用免费。

当前仓库的有效对照是 `experiments/go-runtime-boundary/bench_test.go` 中的 `BenchmarkInterfaceBoxInt` 与 `BenchmarkInterfaceBoxBigValue`：输入随 `i` 变化，结果写入包级 `anySink`，并通过 `-benchmem` 观察分配。

文章不再保留旧 checkout 中没有 raw 的 `BenchmarkBoxBigStruct`、0.79ns 或修正后 12.8ns 样张。

```go
// experiments/go-runtime-boundary/bench_test.go
// 不变量：输入随 i 变化，结果写入包级 sink，编译器不能证明整轮工作无效
func BenchmarkInterfaceBoxInt(b *testing.B) {
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		anySink = i
	}
}
```

可执行检查项：

- 输入使用循环变量，避免整条常量路径被折叠；
- 结果通过返回值、包级 sink 或 `runtime.KeepAlive` 形成可观察使用；
- 运行 `-gcflags=-m` 查看编译器实际做出的逃逸与内联判断；
- 换几组输入确认数字不只对常量成立。

## §2 同一行代码因 sink 生命周期产生两种逃逸结果

同一条转换表达式，放进不同 sink，逃逸分析可能给出不同结果：局部使用可以留在栈上，存入长期存活的容器、返回接口或交给未知调用方则可能转到堆。不要把某个 map、数组或包级 sink 的 `B/op` 当成表达式本身的固定成本。

下面只是对照形状，最终判定仍要看 `-gcflags=-m`。

```go
// 不变量：对照只改变 sink，输入、调用边界与循环结构保持一致
func BenchmarkStackSink(b *testing.B) {
	for i := 0; i < b.N; i++ {
		var v any = i
		intSink = v.(int) // 只在本轮读回，接口值可能留在栈上
	}
}

func BenchmarkGlobalSink(b *testing.B) {
	for i := 0; i < b.N; i++ {
		anySink = i // 包级 sink 让接口值跨迭代存活
	}
}
```

特征：同一操作只更换 sink，allocs 就大幅变化。

可执行检查项：

- 结果是否真的被读取，还是写完就丢；
- sink 的生命周期与尺寸是否让对象跨迭代存活；
- 用 `-gcflags=-m` 确认逃逸判定；
- 对照只改变 sink，不同时改变输入、调用边界与循环结构。

引用数字时必须绑定具体路径，不能把“不逃逸”路径外推到返回接口或长期容器的路径。

## §3 alloc_space 是累计采样的估计量而非单次 B/op

`go tool pprof -sample_index=alloc_space` 适合回答“累计分配主要从哪条调用路径来”，不适合回答“每次调用精确分配多少字节”。Go 的 `runtime.MemProfileRate` 是平均采样间隔，默认约为 **512 KiB** 的累计分配，不是 512B 的固定对齐粒度；profile 会根据采样结果估计调用点的累计空间，因此可能与 `testing.B` 的 `B/op` 相差很大。

两者回答不同问题：`-benchmem` 在固定 benchmark 形状下报告每次操作的分配统计，heap profile 则是在运行期以采样方式定位累计分配或存活空间。一个 profile 样本显示某个函数很热，不足以推出一次调用的对象大小，更不能从单帧推出泄漏。

| 统计口径 | 回答的问题 | 统计方式 | 适用结论 |
| --- | --- | --- | --- |
| `-benchmem` 的 `B/op` | 每次操作分配多少字节 | 固定 benchmark 形状下统计 | 单次成本对照 |
| `-sample_index=alloc_space` | 累计分配主要来自哪条路径 | `MemProfileRate` 采样后估计 | 热点定位 |
| `-sample_index=inuse_space` | 当前存活对象占用多少空间 | 采样快照 | 泄漏嫌疑定位 |

> **表 1**：同一个分配问题在 benchmark 与 profile 里有不同统计口径，不能用采样估计代替单次 `B/op`。

可执行检查项：

- 采样型 profile 只用于定位热点，不用来报精确单次数字；
- 精确对照使用同一输入的 `-benchmem`；
- 记录 `MemProfileRate`、采样持续时间与 `sample_index`；
- 发现矛盾先检查采样设置、输入规模与统计口径，而不是用“512B 粒度”解释。

![Benchmark 规范生命周期：b.ResetTimer 预热排除与 b.RunParallel 多核压测](../../../public/images/b-reset-timer-b-runparallel-lifecycle.svg)

> **图 2**：计时边界、预热排除与并行执行方式共同决定数字含义，参数不同就不能直接比较。

## §4 并发 bench 的整除陷阱与 goroutine 生命周期账

本系列所有并发 bench 都写 `per := b.N / n`——**b.N 不保证整除 n**，剩余循环被丢弃，且 n 个 goroutine 的启动与退出成本混进计时。更隐蔽的版本是 goroutine 间依赖写错，《[channel 的账本](/writing/go-channel-hchan-cost)》里“只补被消费的那侧”的不变量一旦破坏，bench 会直接 deadlock。

最小形状如下，省略了计时边界与错误处理。

```go
// 不变量：总工作量恒等于 n × per，b.N 的余数不计入任何 goroutine
func BenchmarkParallelFixed(b *testing.B) {
	const n = 8
	per := b.N / n
	var wg sync.WaitGroup
	wg.Add(n)
	for g := 0; g < n; g++ {
		go func() {
			defer wg.Done()
			for i := 0; i < per; i++ {
				// 被测工作
			}
		}()
	}
	wg.Wait()
}
```

`b.N / n` 的整数除法会把余数丢掉：n 个 goroutine 的总工作量是 n × per，而不是 b.N。goroutine 的启动与退出成本还会混进计时，所以并发数字忽高忽低时，先核对工作量账本，再怀疑机器。

特征：并发数字忽高忽低；bench 偶发 deadlock。

可执行检查项：

- 并发 bench 总工作量 = n × per，明确接受余数丢弃的误差；
- 先单线程跑通逻辑，再加并发；
- 用 `-cpu` 参数验证可复现性；
- goroutine 间共享状态先证明不变量，避免 bench 偶发 deadlock。

## §5 阻塞操作与 benchtime 相乘会放大总耗时

如果一个 benchmark 每次操作都可能等待 1ms，再用 `-benchtime=10000x`，框架会执行约 10,000 次迭代；总时间至少受等待次数约束，而不会因为操作变慢自动减少 N。

`-benchtime=2s` 与 `-benchtime=10000x` 的语义不同：前者以墙钟时间控制迭代量，后者以固定迭代数控制运行量。

| 参数 | 迭代量由谁决定 | 总耗时边界 | 适用场景 |
| --- | --- | --- | --- |
| `-benchtime=10000x` | 固定 10,000 次 | 单 op 阻塞时长 × 10,000 | 单次成本稳定、可估算 |
| `-benchtime=2s` | 墙钟时间 | 约 2s，外加最后一次迭代 | 含阻塞、抖动或长尾 |

> **表 2**：固定迭代数会把阻塞成本乘法放大，含等待的操作应优先用时间基准。

可执行检查项：

- 阻塞型操作优先用时间基准，例如 `-benchtime=2s`；
- 记录每次操作是否包含 select、channel、锁或网络等待；
- 若必须用 `Nx`，先估算最坏运行时间并给 benchmark 设置外部超时。

## §6 GOMAXPROCS 改变调度路径也改变数字语义

《[channel 的容量边界](/writing/go-channel-hchan-cost)》当前保存的是“独立 drain 下的 send-only 容量对照”，不是无缓冲 ping-pong。因此不能把那组 `34.91–139.0ns` 直接解释成 goroutine 交接或跨 P 唤醒成本。

若要研究 `GOMAXPROCS` 的影响，必须固定为同一个 ping-pong workload，同时跑 `-cpu=1,8`，并保存该 workload 自己的 raw；不能拿 send-only、ping-pong 和 Mutex 争用三种语义拼成一张表。

特征：同样的代码，不同机器核数数字差 20%+。

可执行检查项：

- 结论与核数相关时同时跑 `-cpu=1,8`；
- 引用数字时注明 `GOMAXPROCS`，本系列所有数字都标注“arm64 8 核”；
- 跨机器复用数字前，先核对 workload 语义与 raw 路径。

## §7 循环提升让零分配成为假象

《[interface 装箱](/writing/go-interface-boxing)》的 `BenchmarkInterfaceBoxInt`：8B/op 但 **0 allocs**——接口值本身仍然有写入成本，`allocs/op` 为零也不等于整个操作零成本。是否发生堆分配还要结合对象形状、sink 和逃逸分析判断。

| 观测值 | 能推出 | 不能推出 |
| --- | --- | --- |
| `allocs/op = 0` | 本次循环未发生堆分配 | 操作没有成本 |
| `B/op = 8` | 每次操作写入 8 字节 | 这 8 字节来自堆 |
| `ns/op` 很小 | 被测路径很快 | 目标工作真的发生 |

> **表 3**：三个数各自只覆盖一个侧面，必须联合读取才能判断成本与工作是否真实。

特征：B/op > 0 但 allocs = 0；或常量路径 0/0。

可执行检查项：

- 0 allocs 也要同时看 B/op 与 ns/op；
- 怀疑提升时用 `-gcflags=-m` 查看分配决策；
- benchmem 的 ns、B、allocs 三个数必须一起读，单个数会骗人。

## 总结与重点回溯

七宗罪的共同根源是编译器比你以为的聪明，采样器比你以为的粗。输入用变量、结果必消耗，先堵住死代码与循环提升；sink 别太大、逃逸用 `-m` 确认；采样 profile 只定位不报数；并发先跑通再算量；阻塞用时间基准；跨核结论标核数。

跨文章复用数字时，真正的第一道门不是“同量级”，而是相同操作、输入、`-cpu`、Go 版本和 raw 路径都能对上；不同语义的数字即使接近，也不能拼成趋势。下一步可以拿这份清单逐条过仓库里的 benchmark，优先检查所有 `b.N` 循环中没有 `KeepAlive` 或 sink 的路径。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 输入随循环变量变化，结果被消费 | 编译器仍可能删除无效工作，sink 必须真实可观察 | §1、§7 | 图 1、表 3 |
| 对照只改变 sink | 输入、调用边界与循环结构保持不变 | §2 | 代码对照 |
| 采样 profile 只用于定位热点 | 单次字节数必须用同输入的 `-benchmem` 对照 | §3 | 表 1 |
| 并发总工作量等于 n × per | `b.N` 的余数被丢弃，需接受误差或显式补齐 | §4 | 代码对照 |
| 阻塞操作优先时间基准 | 固定 `Nx` 时总耗时至少为单 op 阻塞时长 × N | §5 | 表 2 |
| 跨核结论标注 `GOMAXPROCS` | 不同核数会改变调度路径与数字语义 | §6 | — |
| `allocs/op` 与 `B/op` 联合读取 | 零堆分配不代表零写入成本 | §7 | 表 3 |

> **表 4**：七条判据分别绑定成立前提与证据位置，任一边界失效都会让 benchmark 数字失去解释力。

## 参考资料

1. Go 官方《testing 包性能测试文档》—— https://pkg.go.dev/testing#hdr-Benchmarks
2. Go 官方 `runtime.MemProfileRate` 文档—— https://pkg.go.dev/runtime#MemProfileRate
3. Go 官方《pprof 文档》与 `-sample_index` 说明—— https://pkg.go.dev/runtime/pprof
4. 前作：[string ↔ []byte](/writing/go-string-byte-conversion)、[interface 装箱](/writing/go-interface-boxing)（本文案例出处）

实验入口：`experiments/go-runtime-boundary/bench_test.go`；统一命令和当前 raw 见 `evidence/go-runtime-boundary/2026-08-16-local/`。本文没有为旧版的失败样张保留独立 raw，因此不再把那些历史数字写成当前基线。

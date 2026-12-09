---
title: "defer 的成本是位置的函数，从 3ns 日常到 30ns 循环税与 74ns panic"
description: "defer 不贵——大多数时候。Go 1.14 的 open-coded defer 让普通 defer 接近直接调用，统一 benchmark 在 Go 1.25.1/arm64 下测得 3.41ns/0 allocs；循环内 100 个 defer 为 3009ns、1609B、101 allocs，约为直接循环的 13.7 倍。panic/recover 浅层 73.96ns、100 层 953ns；这些数字绑定当前命令和环境，原始输出已保存。"
publishedAt: "2026-08-14"
updatedAt: "2026-12-08"
tags: ["Go", "性能优化", "错误处理"]
draft: false
featured: false
series: "Go 的设计边界"
---

**TL;DR：** defer 的成本取决于位置。函数尾部的 defer 走 open-coded 路径，本机 3.41ns/0 allocs，接近直接调用；循环内注册 100 个 defer 为 3009ns/1609B/101 allocs，约 13.7 倍。panic/recover 浅层 73.96ns、100 层 953ns，error 返回约 1.03ns。资源释放可放心用 defer，循环内先测；panic 的进程语义比纳秒账更重要。

## 前言

defer 的账单不是一个常数，而是位置的函数：同一行 `defer f.Close()`，放在函数尾部与放进循环体，走的是两条不同的编译与运行时路径；panic/recover 的价签则挂在栈展开深度上。

本文追问的不是「defer 快不快」，而是它在什么位置被编译成什么代码、从什么深度开始变贵。文中数字来自同一台机器上的统一基准（Go 1.25.1、arm64 8 核），换版本、换架构或换调用形状都需要重测。

> **核心命题卡**
> - **核心问题**：defer 与 panic/recover 的真实成本由什么决定，哪些位置可以放心用，哪些位置必须改结构？
> - **核心判断**：defer 的成本取决于注册位置而非关键字本身；panic 的成本由栈展开深度决定，进程语义风险高于纳秒开销。
> - **适用边界**：结论绑定 Go 1.25.1/arm64 的本机基准与当前 runtime 实现；100 层的差值不能外推成固定每层常数。
> - **跳读索引**：open-coded → §1；循环税 → §2；panic 展开 → §3；分工判据 → §4；判据总表 → 总结

---

![Go defer 三代演进：堆上 defer (30ns) vs 栈上 defer vs 开放编码内联 defer (3ns)](../../../public/images/go-defer-open-coded-heap-panic.svg)

> **图 1**：defer 的三代实现把成本从堆分配与链表注册，压到返回路径上的直接调用；分界点是编译器能否把 defer 展开进函数帧。

## §1 open-coded defer 让函数尾部的 defer 接近直接调用

Go 1.14 引入 open-coded defer：当 defer 位于函数体、且满足条件（数量有限、无循环、可内联）时，不再注册到运行时 defer 链表，而是**直接展开成返回路径上的普通调用**。本机实测（Go 1.25.1，arm64 8 核）：

| 调用方式 | ns/op | allocs/op |
|---|---|---|
| 直接函数调用 | 约 2.2 | 0 |
| `defer`（open-coded 路径） | **3.41** | **0** |

> **表 1**：open-coded defer 把差值压到约 1.2ns 与零分配，代价是 defer 必须落在编译器可展开的函数体内。

defer 一个可内联的函数与直接调用只差约 1.2ns——这就是为什么「defer 有开销」是过时知识：**函数尾部的 defer 已经是编译期展开的代码，不是运行时注册**。日常代码里 `defer f.Close()`、`defer mu.Unlock()` 的成本可以忽略。

## §2 循环里的 defer 为什么要付约 13.7 倍循环税

defer 一旦出现在循环体内，编译器无法 open-code（每轮迭代都是独立的动态注册），只能走运行时慢路径 `deferproc`：**每次迭代堆分配一个 `_defer` 结构并注册进 goroutine 的 defer 链表**，函数返回时 `deferreturn` 再逐个取出执行。实测（循环 100 次迭代，每次一个 defer）：

| 模式 | 总耗时 | 每轮成本 | allocs |
|---|---|---|---|
| 一次函数调用中注册 100 个 defer | **3009ns** | **30.1ns/个** | **101** |
| 一次函数调用中直接调用 100 次 | **220.2ns** | **2.2ns/个** | 0 |

> **表 2**：13.7 倍差距主要来自运行时 defer 记录与堆分配，而不是 defer 关键字本身的执行开销。

```go
// 反例：循环体内注册 defer，迭代次数直接决定 _defer 的堆分配数量
for _, name := range files {
    f, err := os.Open(name)
    if err != nil {
        return err
    }
    defer f.Close() // 不变量：所有句柄都推迟到函数返回时才统一释放
}

// 正例：把资源生命周期收进独立函数，defer 不在循环内
func readOne(name string) error {
    f, err := os.Open(name)
    if err != nil {
        return err
    }
    defer f.Close() // 不变量：defer 与 return 同处一个函数帧，编译器可展开到每个返回路径
    return nil
}
```

**约 13.7 倍差距，主要来自运行时 defer 记录和堆分配**。这里的 100 个 defer 会在函数返回时集中执行，所以它不是「每轮单独返回」的真实请求模型；它仍然能证明循环注册 defer 会把 `_defer` 结构和清理成本累加。修复方式是把资源生命周期包在单独函数里，或在确实需要时显式释放。

## §3 panic/recover 的 74ns 起步与随深度增长的展开税

panic 的真实成本是两段：**构造与抛出的固定开销 + 栈展开的线性税**。实测：

| 场景 | ns/op |
|---|---|
| panic + recover（1 层调用链） | **73.96** |
| panic + recover（100 层递归） | **953.0** |
| error 返回（当前基线） | **1.025** |

> **表 3**：固定开销让浅层 panic 停在几十 ns，而逐帧展开让成本随调用深度继续累加。

读法：

1. **浅层 panic/recover 仍是几十 ns**：73.96ns 不是毫秒级，但比当前 error 基线约 72 倍；异常路径偶尔发生时绝对值不大，热循环里则必须避免。
2. **展开税随深度增长**：100 层 953ns，多出的部分来自逐帧展开；递归或深栈场景用 panic 做控制流，成本与深度相关。
3. **性能不是 panic 的主要风险**：不 recover 的 panic 会打印栈并终止进程；跨 goroutine 的 panic 也不会被另一个 goroutine 的 recover 接住，语义风险比几十 ns 更重要。

另一个 hidden cost：**不 recover 的 panic 会打印全栈并终止进程**——panic 的贵不是性能，是它终止进程的语义；栈越深，回溯成本越高。

![Panic 抛出与栈展开 (Stack Unwinding) 时序：逐层回放 defer 与 recover 捕获](../../../public/images/panic-recover-stack-unwinding-flow.svg)

> **图 2**：panic 沿调用栈逐帧回放 defer，recover 只改变当前 goroutine 的展开终点，不改变展开本身。

## §4 defer 与 panic 的分工取决于位置与展开深度

| 场景 | 选择 | 依据 |
|---|---|---|
| 资源释放、锁解锁（函数尾部） | defer，放心用 | 2~4ns，open-coded 展开 |
| 循环内的清理逻辑 | 移出循环或显式调用 | 当前 100 次基线为 3009ns/101 allocs |
| 异常路径（一次调用链上的失败） | panic/recover 可用 | 当前浅层基线约 74ns，比 error 基线约 72 倍，但绝对值仍小 |
| 深度递归内的失败传播 | 用 error | 展开成本会随调用深度增长；不要把本次 100 层差值外推成固定每层常数 |
| 跨 goroutine 传播错误 | error/通道 | panic 不跨 goroutine 传播 |

> **表 4**：选型的分界线是生命周期位置与调用深度，而不是 defer 或 panic 关键字本身的快慢。

一个常被误解的点：**recover 只能在 defer 里生效**（panic 展开时按 defer 链表执行，recover 必须在展开路径上）——这不是性能设计，是语义设计：recover 站在「清理链」上看栈，与 defer 的注册顺序绑定。

```go
func safeRun(fn func()) (err error) {
    defer func() {
        if r := recover(); r != nil {
            err = fmt.Errorf("panic: %v", r) // 不变量：recover 只在当前 goroutine 的展开路径上生效
        }
    }()
    fn()
    return nil
}
```

## 总结与重点回溯

defer 的性能真相是位置的函数：当前版本的普通 defer 约 3ns，循环注册 100 个 defer 的总成本约 3009ns/101 allocs；panic/recover 是 74ns 起步，100 层约 953ns。

选择标准一句话：**defer 看位置，panic 看深度，panic 的进程语义优先于纳秒级优化**。下一步可以 grep 代码里循环体内的 defer（`for` 块内缩进的 `defer`）并全部移出，再评估 panic/recover 的使用深度，超过 100 层的失败传播改回 error。

实验入口：`experiments/go-runtime-boundary/bench_test.go`（`BenchmarkDefer*`、`BenchmarkPanic*`）；原始输出：`evidence/go-runtime-boundary/2026-08-16-local/raw/closure-defer-panic.txt`。循环 benchmark 的 3009ns 是一次函数中注册 100 个 defer 的总成本，不应误写成任意单个 defer 的固定常数。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 函数尾部的 defer 可放心使用 | 编译器能 open-code，且 defer 不在循环内 | §1 | 表 1 |
| 循环内注册 defer 会走慢路径 | 每轮迭代都新建 `_defer` 并登记链表 | §2 | 表 2、§2 代码 |
| panic 成本随展开深度增长 | 深度越深，逐帧回放 defer 的税越高 | §3 | 表 3、图 2 |
| recover 只对同一 goroutine 的展开有效 | 跨 goroutine 的 panic 无法被外部 recover 接住 | §3、§4 | §4 代码 |
| 错误传播优先用 error | 深度递归与跨 goroutine 场景下 panic 语义不可控 | §4 | 表 4 |

> **表 5**：五条判据分别把成本归因到位置、深度与 goroutine 边界；前提一旦失效，纳秒账就不再是主要风险。

## 参考资料

1. Go 源码 `runtime/panic.go`（`deferproc`/`deferreturn`/`gopanic`/`gorecover`）—— Go 1.25.1 本机源码
2. Go 1.14 Release Notes（open-coded defers）—— https://go.dev/doc/go1.14
3. 前作：[Go 锁成本](/writing/go-lock-cost-futex-rwlock)、[goroutine 栈的成长](/writing/go-goroutine-stack-growth)

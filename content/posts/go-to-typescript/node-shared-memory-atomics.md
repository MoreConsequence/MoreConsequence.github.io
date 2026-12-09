---
title: "SharedArrayBuffer 与 Atomics 无锁同步实践"
description: "从 Go 的 CSP Channel 转向 Node.js 的 Worker Threads，多线程如何安全通信？本文系统拆解 SharedArrayBuffer 物理内存共享、Atomics 原子操作消除数据竞争，以及基于 Futex 的 wait/notify 跨线程握手。"
publishedAt: "2026-09-20"
updatedAt: '2026-12-06'
tags: ["Node.js", "TypeScript", "Worker Threads", "并发编程", "无锁架构"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** Go 开发者习惯通过 CSP Channel（通信来共享内存）在协程间传递状态，而 Node.js 的 `worker_threads` 默认通过 `postMessage` 做结构化克隆（值拷贝）。跨线程传输海量高频状态时，拷贝与 GC 会拖垮吞吐。

对极高吞吐的计数器、状态标志位或环形缓冲区，V8 提供 `SharedArrayBuffer`（SAB），允许多线程直接共享底层物理内存页，但必须配合原子互斥。在 4 个 Worker 各 25,000 次自增的实验中，非原子的 `view[0] = view[0] + 1` 仅得到 37,560（丢失超过 62% 更新），换用 `Atomics.add` 后精确达到 100,000。

结合 `Atomics.wait` 与 `Atomics.notify`，可以在内核 Futex 级别实现零 CPU 占用的跨线程阻塞与唤醒握手。

## 前言

Go 用 Channel 把共享内存挡在语言之外，Node.js 的 `postMessage` 也用结构化克隆换取线程间隔离。两者都把“共享”这件事变成了拷贝，差别只在拷贝发生在哪一层。

常见误读是“零拷贝一定更快”，于是跳过原子原语直接用普通读写操作共享数组。本文用一次写丢失实验和一次 Futex 握手，说明共享内存的收益与正确性代价分别由谁承担。

> **核心命题卡**
> - **核心问题**：Go 式 CSP 通信与 Node.js `postMessage` 拷贝模型，都无法同时满足高频共享状态的低开销与并发安全，`worker_threads` 之间如何建立正确的共享内存同步？
> - **核心判断**：`SharedArrayBuffer` 消除拷贝，但非原子读-改-写必然写丢失；`Atomics` 以硬件级原子操作维持不变量，`wait`/`notify` 把阻塞交给内核 Futex。
> - **适用边界**：仅限同一进程内的 `worker_threads`；主线程不得调用 `Atomics.wait`；跨操作系统进程不适用。
> - **关键证据**：`experiments/node-shared-memory/demo.mjs` 的三条断言——非原子累加仅得 37,560（S1）、`Atomics.add` 精确达到 100,000（S2）、`wait`/`notify` 正确传递 42（S3）。

## §1 跨线程只有拷贝与共享两条路，代价不同

Go 语言通过经典的箴言引导开发者：“不要通过共享内存来通信，而要通过通信来共享内存”。在 Node.js 生态中，标准库没有内置的一等公民 Channel，多线程通信呈现出两条完全分化的路径：

```text
通信路径 A: 消息拷贝模型 (postMessage)
  Worker 1 ─── 结构化克隆 (Deep Copy) ───> 消息队列 ───> Worker 2
  (数据物理隔离，无并发写冲突，但大对象传输存在 GC 与 CPU 拷贝税)

通信路径 B: 内存共享模型 (SharedArrayBuffer + Atomics)
  Worker 1 ──┐
             ├──> [同一块物理内存页 Int32Array] <─── Worker 2
  Worker 3 ──┘              ▲
                            │ 硬件级原子指令 (LOCK XADD)
                   Atomics.add / Atomics.wait
  (零拷贝，极速吞吐，但开发者必须自行承担并发互斥与指令重排风险)

// 不变量：跨线程要么拷贝隔离写冲突，要么共享同一物理页并显式原子化访问。
```

> **图 1**：两条路径的物理内存布局差异，决定拷贝税与并发风险由谁承担。

| 评估维度 | `postMessage` 消息传递 | `SharedArrayBuffer` + `Atomics` |
| --- | --- | --- |
| 内存安全 | 天然绝对安全（线程间无共享状态） | 极易发生数据竞争与写丢失 |
| 传输开销 | 随对象大小线性增长（支持 transferList 零拷贝） | 常数级 \( O(1) \)，直接传递缓冲区引用 |
| 同步原语 | 事件驱动异步回调 | 硬件级原子 CAS、Futex 阻塞与唤醒 |
| 典型应用 | 任务分发、计算结果聚合、RPC 调用 | 高频计数器、自旋锁、环形无锁队列（RingBuffer） |

> **表 1**：真正的分歧不在吞吐上限，而在并发正确性由运行时还是开发者承担。

## §2 非原子读-改-写在多核下必然写丢失

在 JavaScript 中，看似简单的一句自增操作：

```js
// 不变量：读-改-写必须作为不可分割的事务完成，否则并发写会相互覆盖
view[0] = view[0] + 1; // 非原子的读-改-写：并发下会丢失更新
```

在 CPU 指令集层面从来不是一条单步操作。底层硬件将其拆解为三个微指令步骤：
1. **读取（Load）**：将内存地址 `view[0]` 的值加载到当前 CPU 核心的局部寄存器中。
2. **修改（Add）**：在寄存器中执行加 1 操作。
3. **写回（Store）**：将寄存器中的计算结果写回物理内存。

当 4 个 Worker 线程并发执行该循环时，典型的竞态场景如下：
- Worker A 和 Worker B 同时从内存读出值 `100`。
- Worker A 在自己的寄存器计算得到 `101` 并写回内存。
- Worker B 也在自己的寄存器计算得到 `101` 并写回内存。
- 两次并发自增操作本应使计数值升至 `102`，最终内存中却仅为 `101`，Worker A 的计算被静默覆盖。

在实测中，4 个 Worker 各执行 25,000 次递增，期望总值为 100,000。非原子操作由于缓存行冲突与并发读写撕裂，最终测量值仅为 37,560，丢失了 62% 以上的更新。

换用 `Atomics.add(view, 0, 1)` 后：
V8 引擎直接编译为宿主 CPU 的原子总线锁指令（如 x86 架构下的 `LOCK XADD` 指令，或 ARM 架构下的 `LDREX/STREX` 独占指令对）。硬件确保在“读取-修改-写回”完成之前，其他物理核心无法访问该缓存行。测试结果严格精确等于 100,000。

## §3 wait/notify 把阻塞交给内核 Futex

许多高并发算法需要线程在特定条件满足前处于挂起状态。如果使用 `while(view[0] === 0) {}` 空转自旋，会瞬间将 CPU 单核跑满 100%，耗尽电量并挤占操作系统调度配额。

### 用内核挂起替代忙轮询

Node.js 的 `Atomics.wait()` 基于 Linux 内核的 Futex（Fast Userspace Mutex）系统调用实现：
- 线程检查内存地址的当前值。如果等于预期值（如 `0`），操作系统将当前线程的状态置为挂起休眠（Dormant），彻底让出 CPU 执行权。
- 当其他线程修改了状态后，调用 `Atomics.notify()`，内核仅唤醒挂在该内存地址上的指定数量线程。

```js
// 1. Worker 线程侧：无 CPU 消耗的挂起等待
const { parentPort, workerData } = require("node:worker_threads");
const view = new Int32Array(workerData.sab);

// 不变量：仅当当前值等于预期值时才挂起，唤醒后必须重新校验共享状态
const status = Atomics.wait(view, 0, 0, 2000);

if (status === "ok") {
	// 被主线程唤醒后，写入状态
	Atomics.store(view, 1, 42);
	Atomics.notify(view, 1, 1); // 通知主线程
}
```

```js
// 2. 主线程侧：完成初始化后唤醒 Worker
const sab = new SharedArrayBuffer(8);
const view = new Int32Array(sab);

// 不变量：先 store 发布新状态，再 notify 唤醒等待者，顺序不可颠倒
setTimeout(() => {
	Atomics.store(view, 0, 1);
	// 唤醒在 view[0] 上挂起的 1 个 Worker 线程
	Atomics.notify(view, 0, 1);
}, 50);
```

测试实测证明：Worker 线程在 50 毫秒内维持 0% CPU 占用，主线程发出通知后瞬间被唤醒并回填数值 `42`，完成了确定性的微秒级跨线程同步握手。

## §4 共享内存的四条边界：主线程、跨进程与加锁顺序

在生产环境中运用共享内存，必须牢记以下四条底线规则：

1. **主线程不得调用 `Atomics.wait`**：浏览器的 UI 渲染线程和 Node.js 的主事件循环线程严禁调用阻塞性的 `Atomics.wait()`，V8 会直接抛出 `TypeError`，防止事件循环完全冻结。该方法只允许在子 Worker 线程中执行。
2. **跨进程共享不适用**：`SharedArrayBuffer` 仅能在同一个进程内的不同 `worker_threads` 之间共享。若跨越操作系统独立进程（如 `child_process.fork`），必须依赖操作系统 IPC 或操作系统级内存映射（mmap）。
3. **避免死锁与重排序**：多线程访问多个共享原子变量时，必须遵循全局一致的加锁顺序，防止发生哲学家就餐式的死锁。

## §5 实验复现写丢失，也复现原子修复

本机制在 `experiments/node-shared-memory/demo.mjs` 中基于 Node.js 原生运行并通过全部断言：
- 断言 S1：非原子并发累加由于读写撕裂，实测仅为 37,560，写丢失现象直接复现。
- 断言 S2：基于 `Atomics.add` 的原子计数器在 4 线程 × 25,000 次压力下，结果精确达到 100,000。
- 断言 S3：基于 `Atomics.wait` 与 `Atomics.notify` 的跨线程握手逻辑准确传递整数 42，验证了内核 Futex 唤醒机制。

## 总结与重点回溯

回到开篇的矛盾：Go 用 Channel 把共享内存挡在语言之外，Node.js 则把选择权交回给开发者。`postMessage` 用拷贝换取安全，`SharedArrayBuffer` 用零拷贝换取吞吐，代价是必须自己维护原子性与唤醒顺序。

因此工程判据不是“共享内存更快”，而是“当拷贝成为瓶颈且访问可被原子原语完整覆盖时，才引入共享内存”。一旦出现多变量协同或跨进程需求，应退回消息传递或操作系统 IPC。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 共享内存消除结构化克隆的拷贝税 | 同一进程内的 `worker_threads`；跨进程不适用 | §1 / §3 | 表 1 |
| 非原子读-改-写必然写丢失 | 多核并发写同一地址；单线程或地址不重叠时不触发 | §2 | 图 1 / 断言 S1 |
| `Atomics` 原子指令保证更新不丢失 | 所有访问统一走 `Atomics`；混用普通读写仍会撕裂 | §2 | 断言 S2 |
| `wait` / `notify` 以 Futex 挂起替代忙轮询 | 仅子 Worker 可 `wait`；主线程调用抛 `TypeError` | §3 / §4 | 断言 S3 |
| 多原子变量需全局一致的加锁顺序 | 存在嵌套获取多个原子变量的场景 | §4 | — |

> **表 2**：五条判据把“零拷贝收益”与“原子性代价”绑定在一起，越过任一条边界，共享内存就会从优化退化成数据竞争。

## 参考资料

- MDN Web Docs: `SharedArrayBuffer` (<https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer>)
- MDN Web Docs: `Atomics.wait()` and `Atomics.notify()` (<https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics>)
- Linux Programmer's Manual: `futex(2)` fast user-space locking
- 站内对照：Node.js 多进程架构与 IPC 序列化管道，`/writing/node-cluster-ipc`
- 架构演进：无锁并发与 CAS ABA 问题防范，`/writing/lockfree-cas-aba-problem`

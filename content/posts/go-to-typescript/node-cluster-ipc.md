---
title: "Node.js 多进程架构的 Fork 模型与 IPC 通信"
description: "Node.js 如何利用多核 CPU？本文深入剖析 child_process.fork 与 cluster 模块的底层模型，通过代码实测证明父子进程内存物理隔离、IPC 序列化管道机制与任务分发策略。"
publishedAt: "2026-09-20"
updatedAt: "2026-12-08"
tags: ["Node.js", "多进程", "Cluster", "IPC", "架构设计"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** 面对多核服务器，Node.js 默认只有一条 JS 主线程，单个进程最多跑满一个 CPU 核心。业界用 `cluster` 或 `child_process.fork` 把负载摊到多个进程上，其架构本质是无共享（Shared-Nothing）。

每个 fork 出来的子进程是一个全新的 Node 运行时：独立 PID、独立 V8 堆、独立 GC 生命周期。父进程改一个全局变量，子进程读不到；兄弟进程之间也互不可见。跨进程传递的每个字节都要经过 IPC 通道序列化。

代价是通信从同进程内存访问退化为微秒级序列化传输，收益是故障隔离：单个 Worker 崩溃或 OOM 不会拖垮整个服务。本文拆开 fork、句柄传递与监督者模型，并标明这套方案在哪些条件下不成立。

## 前言

在 Go 里，GMP 调度器把成千上万个 Goroutine 摊到所有物理核心，`GOMAXPROCS` 决定上限。换到 Node.js，一个进程只有一条 JS 主线程；32 核机器上只跑一个实例，理论 CPU 上限是 1/32，约 3.1%。

Node.js 10 之后有了 `worker_threads`，但 PM2、Egg.js、NestJS 这类生产框架默认仍用多进程。原因不在性能，而在失败模式：线程共享进程地址空间，一次越界写会带走整个进程；进程之间则由内核地址空间隔开。

> **核心命题卡**
> - **核心问题**：单线程运行时如何吃到多核算力，同时让单个工作单元的崩溃不扩散成全站故障？
> - **核心判断**：Node.js 选择进程而非线程作为隔离单元，用 IPC 序列化开销换取地址空间级隔离；`cluster` 在此之上解决同一端口的多进程共享。
> - **适用边界**：CPU 密集或需要强容灾的常驻服务；跨进程高频共享大对象、要求纳秒级同步的场景，应改用 `worker_threads` 与 `SharedArrayBuffer`。
> - **关键证据**：`experiments/node-cluster-ipc/demo.mjs` 的三条断言——两个子进程 PID 互异（C1）、6 个任务全部正确闭环（C2）、结果由至少两个 Worker 并发完成（C3）；本机无吞吐数字。

---

## §1 用进程而不是线程，买的是地址空间级隔离

| 评估维度 | 多进程架构（Cluster / Fork） | 多线程架构（Worker Threads） |
| --- | --- | --- |
| 内存模型 | Shared-Nothing（物理隔离，无共享） | 共享同一进程虚拟地址空间 |
| 容灾与稳定性 | 强隔离（单个 Worker OOM 或崩溃不影响主干） | 弱隔离（线程引发的非法内存访问会导致全进程崩溃） |
| 垃圾回收（GC） | 各进程拥有独立的 V8 GC，无全局 STW 争用 | 共享部分堆外内存，主线程仍可能受干扰 |
| 端口共享与负载 | 原生支持跨进程分发同一 TCP 监听端口 | 需要主线程手动在套接字层分发连接 |
| 通信开销 | 进程间 IPC 序列化，微秒级开销 | 线程间支持直接共享内存，纳秒级开销 |

> **表 1**：多进程用序列化开销换隔离与容灾，多线程用共享内存换通信效率；对 7×24 的 API 网关，后者换不回可用性。

线程模型的通信优势真实存在：同进程共享内存的读写是纳秒级，而进程间每一次 `process.send` 都要把对象序列化成字节流，再由对端反序列化。这个优势只在通信量远大于故障代价时才划算。

网关类服务的请求彼此独立，跨进程共享大对象的场景很少；而在多线程模型下，一个 native addon 的段错误会让整个进程连同其他线程一起退出。对需要全天候对外提供服务的系统，隔离优先于通信效率。

## §2 fork 执行新的进程映像，父子内存物理隔离

`child_process.fork` 是 `spawn` 的特例：它启动一个新的 Node 进程，并在父子之间建立一条 IPC 通道。理解隔离的关键在于，它不是把父进程的 JS 堆复制一份继续跑，而是执行新的进程映像，能跨过去的只有 argv、环境变量和文件描述符。

```js
// 子进程代码片段
process.on("message", (msg) => {
	if (msg.cmd === "square") {
		// 不变量：__marker 只存在于本进程的 V8 堆，父子与兄弟进程都无法读写它
		globalThis.__marker = (globalThis.__marker ?? 0) + 1;
		process.send({
			id: msg.id,
			result: msg.n * msg.n,
			pid: process.pid,
			// 不变量：marker 只反映本进程收到的消息数，不会被其他 Worker 并发递增
			marker: globalThis.__marker,
		});
	}
});
```

两个子进程回传的 PID 互不相同，各自的 `marker` 从 1 开始独立递增；父进程从未设置 `globalThis.__marker`，在它自己的堆里读到的仍是 `undefined`。并发变量污染在这里不是概率低，而是物理上不可达。

```text
# 不变量：Worker 之间没有直接通道，任何跨 Worker 的数据都必须经主进程转发
               主进程 (Master Process, PID: 78821)
               ├── 监听网络端口 / 任务调度
               ├── 维护工作进程状态心跳
               │
      ┌────────┴──────────────────────────┐
  IPC 通信管道                        IPC 通信管道
      │                                   │
      ▼                                   ▼
Worker 1 (PID: 78822)              Worker 2 (PID: 78823)
[独立 V8 堆内存]                   [独立 V8 堆内存]
[独立事件循环与 GC]                [独立事件循环与 GC]
```

> **图 1**：主进程只持有监听端口与 Worker 状态，Worker 之间没有直接通道，任何跨 Worker 的数据都必须经主进程转发。

隔离同时划出了通信边界。IPC 默认用 JSON 序列化，`undefined`、`BigInt`、循环引用和类实例都会在这条边界上丢失原型或直接报错；需要传递这些结构时，得显式打开 `serialization: "advanced"`，走 V8 结构化克隆。

## §3 cluster 把监听套接字收归主进程再分发

如果两个进程各自 `listen(0.0.0.0:8080)`，第二个会直接收到 `EADDRINUSE`。`cluster` 的做法是把“谁拥有监听套接字”收归主进程，再按平台能力选择分发路径。

| 机制 | 谁执行 accept | 默认平台 | 连接如何落到 Worker |
| --- | --- | --- | --- |
| Round-Robin（`SCHED_RR`） | 主进程 | 除 Windows 外的平台 | 主进程 accept 后，经 IPC 把连接句柄交给 Worker |
| 内核竞争（`SCHED_NONE`） | Worker 自身 | Windows | 主进程把监听套接字传给所有 Worker，由内核在 accept 上分配 |

> **表 2**：RR 把调度权留在进程内，便于做负载感知；内核竞争省掉一次句柄转发，但主进程失去对连接分配的可见性。

RR 路径下，主进程不解析 HTTP，只做 accept 与句柄转发，业务代码完全跑在 Worker 里。这也是为什么主进程一旦阻塞，整个集群的新连接都会停住：它位于所有连接的控制路径上。

第二种路径依赖内核在多个进程的 `accept` 之间做唤醒分配，主进程因此看不到连接落到谁身上。Linux 上的 `SO_REUSEPORT` 提供了一条等价路线：每个 Worker 各自持有一份监听句柄，由内核按连接四元组哈希分流。

## §4 监督者只在 exit 回调补位，不覆盖在飞请求

生产环境里主进程要当监督者：Worker 崩溃后立刻补位，避免容量随故障单调下降。下面这段代码只覆盖“拉起”，不覆盖“停机”。

```ts
import cluster from "node:cluster";
import os from "node:os";

if (cluster.isPrimary) {
	const cpuCount = os.cpus().length;
	// 不变量：稳态下 Worker 数量等于 CPU 核数，不随负载动态扩缩
	for (let i = 0; i < cpuCount; i++) {
		cluster.fork();
	}

	cluster.on("exit", (worker, code, signal) => {
		console.error(`Worker ${worker.process.pid} 异常退出 (${signal || code})，立即拉起新进程补充`);
		// 不变量：每个 exit 事件恰好补一个 Worker，容量在回调返回前恢复
		cluster.fork();
	});
} else {
	// 不变量：Worker 分支只跑业务，监听与调度由主进程持有
	startHttpServer();
}
```

真正的优雅停机需要另一套状态机：先停止接受新连接，再等待在飞请求排空，最后用超时兜底强杀。只靠 `exit` 回调补位，滚动发布时每次仍然会丢掉一部分请求。

### 任务分发池用单调 id 闭环异步结果

离线批处理场景下，主进程维护待办队列与 Worker 空闲表。每个任务分配单调递增的 `id`，Worker 执行完成后原样回传，主进程用 `id → resolve` 的映射把回包对回对应的 Promise。

这里的不变量是一条硬约束：`id` 在一轮分发内必须唯一。一旦两个任务复用同一个 `id`，两个 Promise 会争抢同一份结果，表现为某些任务“成功返回但结果错误”。空闲表的另一个作用，是限制单个 Worker 的在飞任务数。

## §5 本地实验只证明机制，不提供吞吐数字

`experiments/node-cluster-ipc/demo.mjs` 覆盖三条断言：

- C1：派生出的两个子进程 PID 严格与父进程互异，且子进程相互之间 PID 独立。
- C2：6 个平方计算任务分发给多进程池，6 个结果全部正确返回，无计算丢失。
- C3：聚合执行结果的 PID 集合，证明任务确实由至少两个不同的独立 Worker 协同并发完成。

这三条只证明机制成立：PID 隔离、消息闭环、并发分发。它们不提供任何吞吐或延迟数字，单机 demo 的计时结果也不能外推到生产环境。

本文因此不引用压测数据。要判断某套多进程部署是否划算，只能在目标机器的核数、请求形态与 SLO 下自己测量，而不是照搬别人的 QPS。

## 总结与重点回溯

Node.js 的多进程不是“多线程的替代品”，而是一次明确的权衡：用 IPC 序列化与进程启动成本，换取内核地址空间级的隔离和独立 GC。`cluster` 在此之上把同一端口的 accept 收归主进程，让多个 Worker 看起来像一个服务。

这套模型在跨进程高频共享大对象时不成立，此时该换 `worker_threads`；在需要精细优雅停机与容量规划时，监督者本身也需要状态机，而不是一个 `exit` 回调。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 子进程内存与父进程物理隔离 | 普通 JS 堆对象；`SharedArrayBuffer` 与 IPC 通道是显式例外 | §2 | 图 1、C1 |
| 同一端口可被多个 Worker 共享 | 走 `cluster` 或显式句柄传递，不能让两个进程各自 `listen` | §3 | 表 2 |
| 崩溃后容量可自动恢复 | 监督者监听 `exit` 并补位；不覆盖在飞请求 | §4 | 代码切片 |
| 单进程只能跑满一个核 | 纯 JS 主线程；`worker_threads` 与子进程可绕过 | 前言 | 表 1 |
| 进程间通信必须序列化 | JSON 默认丢失 `undefined`、`BigInt` 与原型 | §2 | 图 1 |

> **表 3**：五条判据从隔离、端口、容量与序列化四个层面收束全文，任一前提失效，多进程方案都要重新评估。

## 参考资料

- Node.js Documentation: Cluster Module (<https://nodejs.org/api/cluster.html>)
- Node.js Documentation: Child Process Fork & IPC (<https://nodejs.org/api/child_process.html#child_processforkmodulepath-args-options>)
- 站内对照：Node.js 并发上下文与 Worker Threads 实践，`/writing/node-concurrency-context-cpu`
- 架构演进：SharedArrayBuffer 与 Atomics 无锁多线程共享内存，`/writing/node-shared-memory-atomics`

---
title: "C10K 到 C10M 的 epoll 与内核网络栈演进"
description: "同一个 socket 集合，select/poll 为什么会反复扫描全部连接，epoll 为什么能按就绪事件取结果。把事件驱动、就绪链表、epoll_wait 的数据路径讲透，再解释 C10M 时代瓶颈如何移到多队列、忙轮询与拷贝；附可运行的复杂度模型，并明确它不是内核吞吐 benchmark。"
publishedAt: "2026-08-07"
updatedAt: "2026-12-08"
tags: ["Linux", "网络", "性能", "硬核底层"]
draft: false
featured: false
series: "硬核底层原理"
---

**TL;DR：** C10K（一万并发连接）不是"网络速度不够"，是**单核单位时间能检查多少 socket**的问题。select/poll 每次调用都要**全量扫描**全部 fd——一万个连接哪怕只活跃 10 个，也要扫一万个。

epoll 让**内核登记"谁就绪了"**，每次 `epoll_wait` 只从就绪链表拿结果，复杂度从 O(N) 降到 O(就绪数)。C10M 时代连 epoll 的开销都嫌大：多队列（每 CPU 一条收包队列）+ 忙轮询（busy polling）+ 用户态收发（DPDK/XDP）把中断和拷贝一路压掉。本文把数据从网卡到应用这条路上的账单摊开。

## 前言

C10K 与 C10M 常被当成"连接数调优"话题，真正的瓶颈却不在连接数本身：一次等待要检查多少对象，一包数据要在中断、协议栈和用户态之间搬几次，才决定单核能扛住多少并发。

本文沿这两条成本线，把 select/poll 的全量扫描、epoll 的注册与就绪分离、以及 C10M 时代的多队列与忙轮询串成一条因果链，并用一个只验证扫描量级的计数模型划出“机制推导”与“性能 benchmark”的边界。

> **核心命题卡**
> - **核心问题**：同一个 socket 集合，为什么 select/poll 的等待成本随注册连接数增长，而 epoll 只随就绪事件数增长？
> - **核心判断**：C10K 的算法解是"事件订阅 + 就绪链表取用"；C10M 的瓶颈已移到中断、协议栈与拷贝，解法是多队列、忙轮询与用户态收发。
> - **适用边界**：只做机制与复杂度层面的推导；文中的计数模型验证扫描量级，不代表本机吞吐或延迟 benchmark。
> - **关键证据**：`experiments/epoll-readiness-model/sim.py` 的固定输入计数模型（`wait_calls=1000`、`ready=10`）：100 连接时扫描/就绪比 10.0x，10000 连接时 1000.0x；该模型只验证扫描量级，不含 syscall、协议栈与网络设备。

## §1 select/poll 到一万连接就崩，因为每次等待都要全量扫描

老式 `select` 把 fd 集合传给内核，内核逐一遍历检查是否就绪。每次调用都要扫全量：

```mermaid
flowchart LR
    %% 不变量：每次等待的成本与注册连接数 N 成正比，与就绪数无关
    A["select(fd 0..10000)"] --> B["内核遍历 10000 个 socket"]
    B --> C["返回就绪的 3 个"]
    A -->|"下次循环"| B
```

> **图 1**：select/poll 每次等待都从 fd 0 扫到 fd N，返回的只是“有事件”，并不指出是哪个连接。

三个开销：

- **拷贝**：每次调用都把整个 fd 集合从用户态拷进内核（位图再小也要拷全量）。
- **全量扫描**：一次系统调用 O(N)。
- **只报事件**：它只告诉你"有事件"，不告诉你是哪个 socket——应用还得再自己遍历一遍。

所以 select/poll 的单次等待成本是 **O(N)**；总成本取决于等待调用次数，近似为 `wait_calls × N`。不能把 `O(N²)` 当成协议定律，但在大量连接、频繁唤醒和低就绪率的场景里，重复扫描确实会把 CPU 花在“找活干”上。

![从 C10K 到 C10M 架构演进：select (轮询) -> epoll (红黑树) -> io_uring -> DPDK (内核旁路)](../../../public/images/c10k-to-c10m-io-architecture-evolution.svg)

> **图 2**：从 select 轮询到 epoll 红黑树、io_uring 与 DPDK 的演进，主线是逐步减少扫描、中断与拷贝。

## §2 epoll 把注册、就绪与取就绪拆成两条独立路径

![Linux epoll 内核架构：红黑树、就绪双向链表与中断回调流](../../../public/images/linux-epoll-rbtree-readylist.svg)

> **图 3**：epoll 在内核同时维护注册红黑树与就绪双向链表，中断回调只负责把连接挂上就绪链表。

epoll 把"查询"改成"事件订阅 + 就绪取用"两步：

```mermaid
flowchart LR
    %% 不变量：epoll_wait 只消费就绪链表，不遍历红黑树中的全部注册 fd
    A["epoll_ctl(注册 fd)"] --> B["内核维护红黑树"]
    C["网卡来数据包"] --> D["协议栈找到该连接"]
    D --> R["挂入 epoll 的就绪链表"]
    E["epoll_wait"] -->|"只取就绪链表"| F["返回就绪 epoll_event 数组"]
```

> **图 4**：epoll_ctl 只改注册集合，epoll_wait 只消费就绪链表，两条路径在数据结构上分离。

三个关键数据结构：

1. **红黑树**：管理你注册的 fd（`epoll_ctl` 的 add/del/mod）。
2. **就绪链表**：协议栈处理完一个连接的包，就把它挂上这条链表。
3. **`epoll_wait`**：每次调用**只取链表头部的一段**，不扫整个 fd 集合；`maxevents` 只是每次最多取多少。

因此，`epoll_wait` 返回路径可以近似按**返回的就绪事件数**计价，而不是每次都遍历整个注册集合；注册、唤醒、锁竞争和用户态处理仍然有成本，不能把它简化成“与 N 永远无关”。在低就绪率、大连接集合场景，这个数据路径差异正是 epoll 能跨过 C10K 的重要原因。

一个常被低估的细节：`EPOLLET`（边缘触发）与 `EPOLLLT`（水平触发）的差别在于"就绪状态要不要重复提醒"。LT 在你没读完之前会反复给事件（不易丢但要注意别重复处理）；ET 只提醒一次，接下来想读多少由你决定。用 ET 必须在循环里一直读到返回 `EAGAIN` 再停，否则就绪数据永远留在缓冲区里等不到下一次通知——ET 卡死是一个入门级常见事故。

## §3 C10M 时代瓶颈移到协议栈与拷贝

2013 年的 C10M 演讲指出：即便 epoll 把事件分发做到极致，**瓶颈仍在内核网络栈**——每包中断、协议栈处理、内核到用户态的拷贝。三个发力方向：

1. **多队列网卡（RSS）**：每 CPU 一条收包队列，用中断亲和绑定到固定核，多个核各啃各的队列。
2. **忙轮询（busy polling / NAPI）**：CPU 不睡等中断，改成自己轮询 DMA 缓冲区有没有新包——省掉中断上下文切换，代价是空转耗 CPU。
3. **用户态收发（DPDK/XDP）**：应用直接操作用户态的内存池与网卡环形队列，完全绕开内核协议栈。

```mermaid
flowchart LR
    %% 不变量：中断、协议栈与内核/用户态拷贝是三条独立成本，可分别绕过
    N["网卡包"] --> Q["RSS 每核一队列"] --> D["DMA 到缓冲区"]
    N -->|"传统路径"| K["中断→内核协议栈→socket→拷贝"]
    D -->|"忙轮询/DPDK"| U["用户态直接取"]
```

> **图 5**：C10M 把收包路径从“中断→协议栈→拷贝”拆成多队列、忙轮询与用户态直接取用。

**这笔账的折中**：从"事件分发省 CPU"转向"把中断和拷贝都省掉"。它们省的是 CPU，付的是"专用内核线程 + 专用内存 + 不与原系统复用"。绝大多数业务 C10K 就够，C10M 是为极限密度（边缘节点、抗 DDoS）准备的。

## §4 用复杂度模型隔离“找活干”的成本

旧版本曾写入 Linux 容器 + `wrk` 的精确吞吐、延迟和 CPU 百分比，但当前 checkout 没有服务端源码、容器配置、内核版本、`wrk` 完整命令与 raw 输出；这些数字不能继续当成本机实测。本节只保留一个可复现的计数模型：固定 `wait_calls=1000`、每次只有 10 个连接就绪，比较全量扫描需要检查多少项，以及按就绪事件取结果需要处理多少项。

```bash
# 不变量：总成本 ≈ wait_calls × 每次检查项数，就绪数独立于注册连接数
# 运行复杂度模型，对比 100 与 10000 连接下的扫描开销
python3 experiments/epoll-readiness-model/sim.py \
  --connections 100,10000 --ready 10 --wait-calls 1000
```

```text
# 不变量：模型只统计扫描项与就绪项，不测量 syscall、缓存、协议栈或用户态 handler
ready=10 wait_calls=1000
connections scan_checks ready_events scan_to_ready_ratio
        100      100000        10000                 10.0x
      10000    10000000        10000               1000.0x
```

这组输出只支持复杂度层面的判断：在相同就绪数和等待次数下，注册连接从 100 增到 10000，会让“每次扫描全部连接”的检查量增加 100 倍，而就绪事件处理量不变。它没有测系统调用、缓存、锁、软中断、协议栈、网络设备或用户态 handler，因此不支持“延迟上涨 50 倍”“QPS 达到某个值”或“epoll 一定比 select 快多少”。要取得这些结论，需要在同一 Linux 内核、同一服务、同一客户端线程数和同一连接/就绪分布下做 `wrk`/`perf`/多轮尾延迟实验。

## 总结与重点回溯

select/poll 的账是"每次全扫描、O(N)"，epoll 把它改成"就绪事件链表、O(就绪数)"——这是它能跨过 C10K 的算法原因。C10M 再往前，瓶颈从事件分发挪到中断与拷贝，解法是多队列、忙轮询、用户态收发。**每一层都是在换"钱从哪条路花得最值"。**

下一步：先运行复杂度模型确认“总连接数”和“就绪数”是两个不同变量；如果要回答真实延迟与吞吐，再固定 Linux 内核、服务端实现、客户端线程数、连接复用方式和就绪比例，保存 `wrk`、`perf`、CPU 与 p99 原始输出。不要把模型中的扫描次数直接改写成生产 QPS。模型 raw 与环境记录在 `evidence/epoll-c10k-c10m/2026-08-17-local/`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| select/poll 单次等待为 O(N) | 注册连接多、就绪率低时最明显；不能写成 O(N²) 协议定律 | §1 | 图 1 |
| epoll_wait 按就绪事件计价 | 仍含注册、唤醒、锁竞争与用户态处理成本 | §2 | 图 3、图 4 |
| ET 必须读到 EAGAIN，否则就绪数据会滞留 | 非阻塞 fd；LT 下重复报告可容忍分批读 | §2 | 正文 ET 说明 |
| C10M 瓶颈在中断与拷贝 | 适用于极限密度场景；多数业务 C10K 已够 | §3 | 图 5 |
| 计数模型只验证扫描量级 | 不含 syscall、缓存、协议栈与网络设备 | §4 | 代码输出 |

## 参考资料

1. epoll 手册（Linux man page）—— https://man7.org/linux/man-pages/man7/epoll.7.html
2. Dan Kegel：The C10K problem—— https://www.kegel.com/c10k.html
3. C10M：Defending the Internet at Scale（2013 演讲）—— https://static.usenix.org/venue/lisa2013/slides/graham.pdf
4. Linux 内核 eventpoll.c 实现—— https://github.com/torvalds/linux/blob/master/fs/eventpoll.c
5. 内核文档：NAPI 与忙轮询—— https://www.kernel.org/doc/html/latest/networking/napi.html

> 延伸阅读：epoll 就绪链表里到底等着什么，见[Socket 背压：慢消费者如何盯住你的服务](/writing/socket-backpressure-slow-consumer)；网络栈那部分数据的搬运账见[一次网络请求的数据被搬了几次](/writing/zero-copy-sendfile-io-uring)；连接关多的节奏与 TIME_WAIT 的代价见[TIME_WAIT 到底在保护谁](/writing/time-wait-connection-reuse)。

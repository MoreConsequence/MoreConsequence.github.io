---
title: "TCP 握手的 SYN 队列与 accept 队列"
description: "TCP 服务端从收到 SYN 到应用 accept()，中间要过两道队列：SYN 队列（半连接，等第三次握手）和 accept 队列（完整连接，等应用收）。仓库内 probe 在 Darwin 上以 backlog=2、6 个并发连接观察到 2 个成功、4 个超时；结果受内核与调度影响，不能当作跨平台容量公式。"
publishedAt: "2026-08-10"
updatedAt: '2026-12-07'
tags: ["网络", "TCP", "Linux"]
draft: false
featured: false
series: "网络协议"
---

**TL;DR：** TCP 握手在服务端是两道队列的接力：SYN 队列收半连接、等第三次握手的 ACK；accept 队列收完整连接、等应用调用 `accept()`。两条上限分别由 `listen(backlog)` 与 `net.core.somaxconn`、`net.ipv4.tcp_max_syn_backlog` 取小决定；队列满时 Linux 默认静默丢包，客户端通常只看到超时。本地探针只演示排队现象，不能当跨平台容量公式。

## 前言

教科书把三次握手画成 SYN、SYN+ACK、ACK 三次箭头往返。真正决定服务端能否接住新连接的，不是箭头数量，而是两次入队：半连接先排队，完整连接再排队，应用还要主动取走。

只要应用取连接的速度慢于连接到达的速度，accept 队列就会堆满；只要客户端的 ACK 跟不上，SYN 队列也会堆满。超时的本质不是「谁慢了」，而是「队列容不下排队的人」。

> **核心命题卡**
> - **核心问题**：TCP 服务端从收到 SYN 到应用 `accept()` 之间经过哪两道队列，各自容量由什么决定，队列满时客户端看到什么？
> - **核心判断**：SYN 队列管半连接、accept 队列管完整连接；两条上限都由 `listen(backlog)` 与内核参数取小决定，队列满时 Linux 默认静默丢包而不是回 RST。
> - **适用边界**：适用于 Linux 服务端与常规 TCP 握手；SYN cookies、不同内核版本、容器网络与客户端提前关闭都会改变实际表现。
> - **跳读索引**：两段式流水线 → §1；容量合同 → §2；两种溢出症状 → §3；accept 队列重灾区 → §4；本地探针边界 → §5；队列之外的预算 → §6；总结反查 → §末。

---

## §1 TCP 握手在服务端是两道队列接力，不是一次箭头往返

![TCP 半连接队列 (SYN Queue) 与全连接队列 (Accept Queue) 溢出丢包模型](../../../public/images/tcp-syn-queue-accept-backlog-overflow.svg)

> **图 1**：SYN 到达先入半连接队列，第三次握手的 ACK 到达后移入 accept 队列，只有应用调用 `accept()` 才真正取走连接。

服务端从收到 SYN 到应用拿到连接，中间是一条两段式流水线：

```mermaid
%% 不变量：SYN 入半连接队列，ACK 后移入 accept 队列，只有 accept() 才取走
flowchart LR
    C["客户端"] -->|"1. SYN"| A["SYN 队列<br/>半连接<br/>等 ACK"]
    A -->|"2. ACK 到达"| B["accept 队列<br/>完整连接<br/>等 accept()"]
    B -->|"3. accept()"| S["应用<br/>取得已建立连接"]
    A -. "容量不够丢包" .-> C
```

> **图 2**：两次入队把「内核完成握手」与「应用取走连接」拆成两个独立瓶颈，任一段堵住都会表现为客户端连接超时。

- **SYN 队列（半连接）**：收到 SYN 就入队，内核同时回 SYN+ACK，等待客户端的 ACK；此时还没有完整 socket，状态为 `SYN_RECEIVED`。
- **accept 队列（全连接）**：三次握手完成后移入，等待应用调用 `accept()` 取走；内核只负责把连接准备好，取走动作仍由用户进程完成。

排队是数学问题：只要应用 `accept()` 的速度慢于连接到达速度，accept 队列就会堆满；只要 ACK 到达速度跟不上，SYN 队列也会堆满。超时的本质不是谁更慢，而是队列容不下排队者。

## §2 队列容量由 listen(backlog) 与内核参数取小决定

两条队列的上限不是由同一个参数单方面决定：

| 队列 | 上限公式（Linux） | 常见默认值 |
| --- | --- | --- |
| accept 队列 | `min(listen(backlog), net.core.somaxconn)` | `somaxconn` 常见 4096，旧内核常见 128 |
| SYN 队列 | 约 `min(backlog, net.ipv4.tcp_max_syn_backlog)`，不同版本有细节差异 | `tcp_max_syn_backlog` 常见 1024 |

> **表 1**：accept 队列与 SYN 队列的上限分别受不同内核参数约束，应用传入的 backlog 只是候选值，不是最终容量。

关键点有三条：

1. **`listen(backlog)` 会被截断**：应用传 4096，但 `somaxconn` 只有 128 时，实际容量按小的算。排查时不要只看应用代码里的数字。
2. **SYN 队列有独立上限**：`tcp_max_syn_backlog` 只影响半连接队列，且深度依赖机器内存；它不等于「全部连接数限制」。
3. **版本差异会影响系数**：新版内核的 SYN 队列上限还与 `listen(backlog)` 联动，部分发行版会再乘系数。想拿精确数，直接读 `sysctl`，不要背公式。

```bash
# 不变量：ss 第二列 Recv-Q 是当前 accept 队列长度，第三列 Send-Q 是上限
$ ss -lnt
LISTEN 0    128   0.0.0.0:8080   ...
LISTEN 2    4096  0.0.0.0:443    ...
```

`ss -lnt` 的两列就回答了「是否堵住」：Recv-Q 是已握手完成但尚未被 `accept()` 取走的连接数，Send-Q 是内核为这个监听 socket 设的队列上限。当前长度逼近上限，说明应用取连接太慢。

## §3 SYN 队列满与 accept 队列满的表现不同，排查入口也不同

两条队列满时的现象完全不同，这是排查的第一步：

| 症状 | 哪条队列满 | 常见原因 | 直接证据 |
| --- | --- | --- | --- |
| 客户端 SYN 重传、握手超时 | SYN 队列 | 半连接过多，如 SYN flood 或慢速重试 | `netstat -s` 的 `SYN to LISTEN dropped` 计数 |
| 客户端 connect 卡住，应用收不到新连接 | accept 队列 | 应用 `accept()` 慢或被阻塞 | `ss -lnt` 的 Recv-Q 逼近 Send-Q |
| 客户端收到 RST `connection refused` | 一般不是队列 | 端口无人监听或应用主动拒绝 | `ss -lnt` 看不到该端口 |

> **表 2**：SYN 队列溢出表现为握手超时，accept 队列溢出表现为连接取不走；RST 通常指向监听缺失，而不是队列满。

Linux 队列满时默认静默丢包，不会回 RST。客户端只能看到 connect 超时，于是很容易被误判为网络问题。排查顺序应先用 `ss` 定位队列，再看内核计数器：

```text
# 不变量：先看 accept 队列当前量，再看半连接溢出计数，最后才判断是调 backlog 还是加速 accept
1. ss -lnt 看第二列是否顶到上限          -> accept 队列取不走
2. netstat -s | grep "SYNs to LISTEN sockets dropped"  -> SYN 队列溢出
3. 对比两条队列的溢出计数，判断先修哪一段
```

![Accept Queue 全连接队列溢出排查：netstat -s 与 ListenDrops 指标观测](../../../public/images/tcp-accept-queue-drop-overflow-metrics.svg)

> **图 3**：accept 队列溢出会同时出现在 `ss` 的队列长度与内核丢包计数里；只看其中一个指标容易把「应用取走得慢」误判成「网络丢包」。

## §4 accept 队列满不等于应用挂掉，而是应用活着却取不走连接

生产上最常见的情况不是进程死亡，而是应用活着但无法及时 `accept()`：线程池塞满、主线程被锁、事件循环被长任务占住，都会让已完成的连接堆在上层队列里。

此时进程可能仍然存活、CPU 也不一定跑满，但客户端会持续连接超时。因为 accept 队列满后，内核不再接收新的握手完成连接，外部看到的就是「服务在，但连不上」。

对策应先修再容错：

1. **先分清哪条队列慢**：`ss -lnt` 的 Recv-Q 对应 accept 队列；SYN 溢出要看独立计数器，不要混为一谈。
2. **再调大上限**：提高 `listen(backlog)`，同时核对 `somaxconn` 与 `tcp_max_syn_backlog`；部分运行时的默认 backlog 偏低，需按版本确认。
3. **最后加速取连接**：扩大 accept 线程池、使用非阻塞事件循环，避免把业务 IO 放进 accept 路径。
4. **无法接管时再让失败显式化**：`net.ipv4.tcp_abort_on_overflow=1` 会让溢出直接回 RST，客户端立刻失败而不是卡到超时；只在服务确实无法承接时启用。

## §5 本地探针只能证明未 accept 会排队，不能给出跨平台容量

实验脚本 `experiments/tcp-syn-backlog/probe.py` 起一个不调用 `accept()` 的监听 socket，让多个客户端并发完成 `connect()`，并在客户端结束前保持成功连接打开，减少「客户端过早关闭」带来的调度噪声。

```bash
# 不变量：监听端始终不 accept，成功连接必须留在队列里；超时数只反映该 backlog 与调度条件下的排队
python3 experiments/tcp-syn-backlog/probe.py \
  --backlog 2 --clients 6 --timeout 0.5 --hold 1.0
```

本次运行环境是 Darwin 25.5.0、Python 3.14.5，输出如下：

```text
# 本地探针的期望输出，不是跨平台容量公式
platform=Darwin 25.5.0 python=3.14.5
backlog=2 clients=6 timeout_s=0.5 hold_s=1.0
connected=2 timeout=4 errors=0
```

这次运行支持的结论是：在该 OS、该 backlog、该客户端超时与调度条件下，监听 socket 不调用 `accept()` 时，6 个并发连接中有 2 个完成、4 个超时；一旦开始取走队列，结果就会改变。

它不支持「所有系统 backlog=2 都只能容纳 2 个连接」。backlog 语义、SYN cookies、回环实现与客户端关闭时序都可能不同；Darwin 的探针输出不能冒充 Linux SYN 队列容量。

Linux 上可另开终端观察 `ss -lnt` 的 Recv-Q/Send-Q 与内核统计。原始输出与环境记录在 `evidence/tcp-syn-queue-backlog/2026-08-17-local/`。

## §6 排完队列还要区分连接配额、TIME_WAIT 与业务超时

队列不是连接数的全部预算。排队的是未完成的握手，握手完成之后还有几类独立限制：

1. **`accept()` 返回后的业务超时**：属于线程池或连接池容量问题，不再由监听队列决定。
2. **文件描述符与进程上限**：`fs.file-max`、`ulimit -n` 是配额，不是队列；队列没满也可能因为 fd 耗尽而接不住连接。
3. **TIME_WAIT 残留**：关闭侧积累的 2MSL 状态会影响端口复用，但不要把它混入握手队列的观察。
4. **框架默认 backlog**：部分运行时默认值偏低，但应先由 `ss` 确认堵在 accept 队列，再决定是否上调，避免盲调。

延伸阅读：握手建立之后的连接池容量见[连接池的容量是算出来的](/writing/connection-pool-math-timeout)；握手超时重试见[TCP 重传超时与 RTO 的账](/writing/tcp-retransmit-timeout-rto)；连接关闭侧见[TIME_WAIT 与连接复用](/writing/time-wait-connection-reuse)。

## 总结与重点回溯

TCP 连接建立的质量，最终是两个队列的排队问题：SYN 队列管半连接，accept 队列管完整连接，两条上限都由 `listen(backlog)` 与内核参数取小决定。

队列满时系统通常不拒绝、只静默丢包，应用侧表现为握手超时。排查的第一动作不是调大 backlog，而是先用 `ss -lnt` 分清是哪条队列堵住，再决定加速 `accept()` 还是调整内核参数。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 握手是两道队列的接力 | 常规 TCP 握手；SYN cookies 与早期丢弃会改变路径 | §1 | 图 1、图 2 |
| accept 队列上限取 `min(backlog, somaxconn)` | Linux；不同版本与容器网络可能改写默认值 | §2 | 表 1、`tcp(7)` |
| SYN 队列上限受 `tcp_max_syn_backlog` 约束 | 版本差异会改变与 backlog 的联动系数 | §2 | 表 1、ip-sysctl |
| 队列满默认静默丢包，客户端只看到超时 | 未开启 `tcp_abort_on_overflow` 时成立 | §3 | 表 2、图 3 |
| accept 队列满常是应用取不走，不是进程死亡 | 应用仍存活但 `accept()` 被阻塞或线程池耗尽 | §4 | `ss -lnt` |
| 本地探针只证明排队现象 | Darwin 单机、固定 backlog 与调度条件，不能外推容量 | §5 | `probe.py`、`evidence/` |

## 参考资料

- [Linux 内核文档：ip-sysctl](https://docs.kernel.org/networking/ip-sysctl.html)：`somaxconn`、`tcp_max_syn_backlog`、`tcp_abort_on_overflow` 等参数。
- [How TCP backlog works in Linux](https://veithen.io/2014/01/01/how-tcp-backlog-works-in-linux.html)：SYN/accept 双队列与丢包行为。
- [ss(8) 手册](https://man7.org/linux/man-pages/man8/ss.8.html)：listen socket 上 Recv-Q / Send-Q 的含义。

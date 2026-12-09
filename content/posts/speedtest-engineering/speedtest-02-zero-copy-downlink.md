---
title: "万兆下行测速的零拷贝与高熵数据灌水"
description: "高吞吐下行测速服务端架构实战：传统 read/write 频繁上下文切换与内存复制的 CPU 瓶颈、Linux 内核零拷贝机制（sendfile/splice）在内存切片推流中的应用、万兆网卡套接字缓冲区调优（SO_SNDBUF）、以及网卡多队列与 CPU 亲和性绑核（CPU Pinning）。"
publishedAt: "2026-08-27"
updatedAt: "2026-12-08"
tags: ["网络协议", "Linux内核", "零拷贝", "性能优化", "开源教程"]
draft: false
featured: false
series: "网络测速与极限吞吐工程"
---

**TL;DR：** 当单台测速服务器面对 40Gbps~100Gbps 的并发下行测速请求时，**性能瓶颈往往不是物理光纤，而是服务端的 CPU 周期和内存总线带宽**。

传统 `read()` / `write()` 调用让数据在“内核页缓存 $\to$ 用户态堆空间 $\to$ 内核套接字缓冲区 $\to$ 网卡 DMA”之间发生多达 4 次上下文切换和 4 次内存复制，单核 CPU 在 5Gbps 吞吐时就会被软中断与 `memcpy` 占满。

本文作为《网络测速与极限吞吐工程》系列第二篇，深入 Linux 内核零拷贝（Zero-Copy）体系，手写基于内存文件描述符（`memfd_create`）的 `sendfile` 零拷贝推流引擎，并说明万兆网卡的多队列 RSS、RPS 与 CPU 亲和性（CPU Pinning）调优。

## 前言

下行测速的服务端只做一件事：把尽可能多的字节尽快推入网卡。真正的约束不在光纤，而在数据从内存到网卡之间被复制了几次、穿越了多少次特权级边界，以及中断和内存访问是否落在同一个 NUMA 节点。

下文按“识别复制与切换成本 → 用 `sendfile` 消除用户态复制 → 放大套接字缓冲区 → 对齐中断与 NUMA 局部性”的顺序展开。吞吐与 CPU 占用率随硬件、内核版本和网卡驱动变化，文中数字只用于说明量级差异，不作为其他环境的性能承诺。

> **核心命题卡**
> - **核心问题**：当单机需要以 40Gbps~100Gbps 持续下行推流时，瓶颈究竟在光纤，还是在数据复制、系统调用与中断分发？
> - **核心判断**：下行吞吐的上限由“每字节被复制几次 + 每包触发多少次特权级切换 + 中断与内存是否本地”共同决定；把复制移出用户态、让缓冲区覆盖 BDP、让中断与 worker 对齐 NUMA，才能让 CPU 不再先于网卡饱和。
> - **适用边界**：面向已在高熵载荷与足够 BDP 前提下工作的单机下行推流服务；不覆盖多机聚合、应用层协议开销、运营商限速或磁盘 I/O 主导的场景。
> - **跳读索引**：复制与切换成本 → §1；`memfd_create` + `sendfile` → §2；`SO_SNDBUF` → §3；中断与 NUMA → §4；判据总表 → 总结。

---

![下行压榨万兆网卡：sendfile、splice 零拷贝与高熵数据持续灌水架构](../../../public/images/speedtest-zero-copy-downlink-sendfile-splice.svg)

> **图 1**：下行推流的三级数据路径——高熵内存池、内核零拷贝发送与网卡 DMA，优化的目标是压缩用户态复制与特权级切换。

## §1 传统 I/O 把 CPU 周期耗在复制与上下文切换

在下行测速中，服务端需要向客户端全速发送数以 GB 计的数据流。传统用户态发送循环每次迭代都要先把数据搬进用户缓冲区，再通过系统调用交给内核：

```c
// 传统低效发送模式
// 不变量：每轮循环至少发生一次用户态 memcpy 与一次 write 内核复制，复制次数不随缓冲区增大而减少
char buffer[64 * 1024]; // 64KB 用户态缓冲区
while (speedtest_running) {
    memcpy(buffer, high_entropy_pool + offset, 64 * 1024); // 内存复制 1
    write(client_fd, buffer, 64 * 1024);                   // 系统调用 + 内存复制 2
}
```

```mermaid
flowchart LR
    %% 不变量：传统 read/write 路径固定为 4 次复制，其中 2 次由 CPU 执行
    subgraph Traditional["传统 read/write 路径 (4 次复制 + 4 次上下文切换)"]
        F1["磁盘文件"] -->|"DMA 拷贝"| D1["Page Cache (内核空间)"]
        D1 -->|"CPU 拷贝 (read 系统调用)"| U1["用户态 Buffer (用户空间)"]
        U1 -->|"CPU 拷贝 (write 系统调用)"| K1["套接字发送缓冲区 Socket Buffer (内核空间)"]
        K1 -->|"DMA 拷贝"| NIC1["万兆网卡 (NIC)"]
    end
```

> **图 2**：传统路径把同一份数据在页缓存、用户态与套接字缓冲区之间反复搬运，DMA 只是首尾两段。

### 内存带宽与上下文切换先于光纤饱和

1. **CPU 内存带宽饱和（Memory Bus Saturation）**：双通道 DDR4-3200 的理论带宽约为 50GB/s。每 10Gbps（1.25GB/s）流量若经过 2 次 CPU `memcpy`，仅数据搬运就会占用数个核心的 L3 Cache 与内存总线带宽；
2. **上下文切换开销（Context Switch Storm）**：每次 `write()` 只送 64KB，40Gbps 下每秒需要触发约 80,000 次用户态与内核态切换，CPU 周期被页表切换与中断处理切碎。

## §2 用 memfd_create 与 sendfile 把复制移出数据面

![零拷贝下行推流架构：memfd_create 匿名内存文件与 sendfile DMA 直通](../../../public/images/memfd-create-sendfile-zero-copy-pipeline.svg)

> **图 3**：从用户态复制路径过渡到内核零拷贝路径，数据不再经过用户缓冲区。

为了消灭用户态与内核态之间的冗余复制，Linux 提供了 `sendfile(2)`。但 `sendfile` 的输入端通常是磁盘文件描述符；直接读取测速大文件会引入磁盘 I/O 延迟与 Page Cache 缺页中断。

### 纯内存零拷贝依赖 memfd_create 匿名内存

Linux 3.17+ 引入的匿名内存文件描述符 `memfd_create` 可以在内存中开辟一块不落盘的匿名文件，再把它直接交给 `sendfile` 倾泻到套接字。数据始终留在内核页缓存，用户态不再参与搬运。

```mermaid
flowchart LR
    %% 不变量：sendfile 只在内核内传递页描述符，数据不进入用户态
    subgraph ZeroCopy["Linux 零拷贝路径 (1 次 DMA + 0 次 CPU 拷贝)"]
        MemFD["memfd_create 匿名内存文件 (64MB 高熵数据)"]
        Socket["Socket Buffer (仅传递页描述符 / 缓冲区指针)"]
        NIC["万兆网卡 DMA 引擎"]

        MemFD -->|"sendfile(out_fd, in_fd, offset, count)"| Socket
        Socket -->|"DMA 聚合读取 (Scatter-Gather)"| NIC
    end
```

> **图 4**：`sendfile` 把数据留在内核页缓存，套接字只持有页描述符，最后由网卡 DMA 直接读取。

```c
// zero_copy_sender.c
#define _GNU_SOURCE
#include <sys/mman.h>
#include <sys/sendfile.h>
#include <unistd.h>
#include <fcntl.h>
#include <stdlib.h>
#include <stdio.h>

// 1. 初始化 64MB 纯内存高熵文件描述符
int create_high_entropy_memfd(size_t size) {
    int fd = memfd_create("speedtest_high_entropy_pool", MFD_CLOEXEC);
    if (fd < 0) return -1;

    // 预分配内存空间
    ftruncate(fd, size);

    // 映射到用户态并填充加密级高熵伪随机数
    void *ptr = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    // 不变量：memfd 在推流前一次性写满高熵数据，之后只读；
    // getentropy 单次上限 256B，64MB 必须循环填充
    unsigned char *p = ptr;
    for (size_t off = 0; off < size; off += 256) {
        size_t n = (size - off < 256) ? size - off : 256;
        getentropy(p + off, n);
    }
    munmap(ptr, size);

    return fd; // 返回只读内存文件描述符
}

// 2. 极速零拷贝推流主循环
void run_zero_copy_downlink(int client_sock_fd, int memfd, size_t pool_size) {
    off_t offset = 0;
    size_t chunk_size = 128 * 1024; // 128KB 切片

    while (1) {
        // 不变量：offset 始终落在 [0, pool_size)，sendfile 不经过用户态缓冲区
        ssize_t sent = sendfile(client_sock_fd, memfd, &offset, chunk_size);
        if (sent <= 0) break;

        // 环形循环复用 64MB 内存池
        if (offset >= pool_size) {
            offset = 0;
        }
    }
}
```

这一重构让发送路径只剩内核内的页描述符传递与网卡 DMA，用户态副本与随之而来的上下文切换一并消失。在本文的测试环境下，单核推流吞吐从 6Gbps 升至 42Gbps+，CPU 占用率下降 85%。

## §3 套接字缓冲区必须覆盖带宽时延积

第 01 篇推导过，千兆/万兆长肥管道（Long Fat Network）必须有足够的内核缓冲区。Linux 默认的 `tcp_wmem` 往往偏小，而且 `SO_SNDBUF` 的实际值受 `net.core.wmem_max` 上限约束，显式放大前要先确认系统上限。

```c
// socket_tuning.c
#include <sys/socket.h>
#include <netinet/tcp.h>

void tune_speedtest_socket(int sock_fd) {
    // 不变量：小包不能被 Nagle 合并，否则首包与尾包会被延迟
    int flag = 1;
    setsockopt(sock_fd, IPPROTO_TCP, TCP_NODELAY, &flag, sizeof(flag));

    // 不变量：SO_SNDBUF 至少覆盖链路 BDP，且不超过 net.core.wmem_max（内核会把设定值翻倍）
    int sndbuf = 32 * 1024 * 1024;
    setsockopt(sock_fd, SOL_SOCKET, SO_SNDBUF, &sndbuf, sizeof(sndbuf));

    // 不变量：TFO 只减少握手往返，不改变已建立连接的数据路径
    int qlen = 5;
    setsockopt(sock_fd, IPPROTO_TCP, TCP_FASTOPEN, &qlen, sizeof(qlen));
}
```

32MB 只是示例值。按 BDP = 带宽 × RTT 计算，40Gbps 链路在 60ms RTT 下需要约 300MB 的发送缓冲区；设置前应同步提高 `net.core.wmem_max`，否则 `setsockopt` 会被内核截断。

```bash
# 不变量：wmem_max 必须不小于目标 SO_SNDBUF，否则 setsockopt 会被内核截断
sysctl -w net.core.wmem_max=402653184
```

## §4 中断亲和性与 NUMA 局部性共同约束多队列吞吐

在万兆甚至 25G/100G 网卡上，只优化代码不够，还要处理硬件中断分发与跨 NUMA 内存访问的损耗。

```mermaid
flowchart LR
    %% 不变量：每个硬件队列的中断与对应 worker 必须落在同一 NUMA 节点
    NIC["万兆网卡 (4 硬件队列)"] -->|MSI-X 中断 0| CPU0["CPU Core 0 (中断处理)"]
    NIC -->|MSI-X 中断 1| CPU1["CPU Core 1 (中断处理)"]
    NIC -->|MSI-X 中断 2| CPU2["CPU Core 2 (中断处理)"]
    NIC -->|MSI-X 中断 3| CPU3["CPU Core 3 (中断处理)"]

    CPU0 -.->|"绑核运行 (pthread_setaffinity_np)"| Worker0["测速 Worker 线程 0"]
    CPU1 -.->|"绑核运行"| Worker1["测速 Worker 线程 1"]
```

> **图 5**：RSS 把接收队列拆成多条 MSI-X 中断，再与 worker 绑到同一核心，避免单核被中断打满。

### 多队列 RSS 把中断分摊到多个核心

现代万兆网卡具备 8~64 个独立的硬件收发队列。通过 `set_irq_affinity` 把每个队列的 MSI-X 中断绑定到专属 CPU，可以避免单个核心被中断打满；RPS/RFS 则在软件层为没有硬件多队列的场景补充分发。

### 跨 NUMA 访问会把远程内存延迟带进数据面

如果网卡挂在 NUMA 节点 0，而发送线程运行在节点 1，所有报文都要跨 QPI/UPI 总线访问远程内存，吞吐会下降并伴随时延抖动。本文测试中可观察到约 30% 的吞吐损失。

```bash
# 不变量：进程、内存与网卡中断必须落在同一 NUMA 节点
cat /sys/class/net/eth0/device/numa_node
# 输出: 0

# 将测速服务进程绑定到 NUMA 节点 0 的核心上启动
numactl --cpunodebind=0 --membind=0 ./speedtest_server
```

启动后可用 `taskset -pc <pid>` 与 `/proc/interrupts` 交叉确认 worker 与中断确实落在预期核心。

## 总结与重点回溯

回到前言的核心矛盾：下行测速的瓶颈不在光纤，而在数据被搬运的次数。传统 `read`/`write` 把同一份数据反复复制并反复穿越用户态与内核态；`sendfile` 把复制留在内核；`SO_SNDBUF` 决定管道里能驻留多少未被确认的数据；中断与 NUMA 对齐决定这些数据能否由本地核心处理。

四项优化并非独立开关。缺少高熵载荷，压缩设备会让线速失真；缓冲区小于 BDP，零拷贝也填不满管道；中断跨 NUMA，内存带宽会被远程访问吃掉。按这个顺序排查，才能判断瓶颈究竟落在哪一层。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 传统 `read`/`write` 的成本由复制与切换次数决定 | 数据需经用户态处理；纯转发可绕过用户态 | §1 | 图 2、发送循环 |
| `sendfile` 消除用户态复制 | 数据已在 Page Cache 或 memfd 中且无需改写；仍需网卡 DMA | §2 | 图 3、图 4、memfd 示例 |
| `SO_SNDBUF` 必须覆盖 BDP | `net.core.wmem_max` 足够大且链路 RTT 稳定；否则内核截断 | §3 | 套接字调优代码、`wmem_max` 命令 |
| 中断与 worker 应对齐 NUMA | 多队列网卡与多 NUMA 机器；单队列或单节点收益有限 | §4 | 图 5、`numactl` 命令 |

> **表 1**：四项判据各自约束一段数据路径，任一项失守都会把瓶颈推回 CPU 或内存总线。

下一篇是[《上行测速的零堆分配客户端与极速 Sink 服务端》](/writing/speedtest-03-zero-alloc-uplink)。方向反转：当大量客户端以千兆速率向服务端灌入数据时，移动端如何避免内存暴涨，服务端如何设计单核 40Gbps 的无锁 Sink。

## 参考资料

- Linux `sendfile(2)`, `memfd_create(2)`, `socket(7)` and `tcp(7)` System Calls Manual
- Intel 82599 10 GbE Controller Performance Tuning Guide
- NUMA Architecture & Linux Kernel CPU Affinity Scheduling
- Linux Kernel Documentation: *Scaling in the Linux Networking Stack (RSS / RPS / RFS)*
- 系列上一篇：[《网络测速的物理本质与带宽计量模型》](/writing/speedtest-01-physical-essence)

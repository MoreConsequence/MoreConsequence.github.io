---
title: "Linux 网络收发包路径 从网卡 DMA 到 sk_buff 内存流转"
description: "深入 Linux 内核网络收包物理全景：从光电信号到网卡硬件 DMA 直传、RX/TX Ring Buffer 环形缓冲区管理、硬中断到 NAPI 软中断（net_rx_action）批量轮询，再到 sk_buff 控制头与数据区分离的零拷贝流转机理。"
publishedAt: "2026-08-30"
updatedAt: '2026-12-07'
tags: ["Linux内核", "网络协议栈", "NAPI", "DMA", "sk_buff", "性能调优"]
draft: false
featured: true
series: "Linux 内核网络与 eBPF 性能工程"
---

# Linux 网络收发包路径 从网卡 DMA 到 sk_buff 内存流转

**TL;DR：** Linux 收包不是一次系统调用，而是一条由硬件 DMA、Ring Buffer 描述符环与 NAPI 中断-轮询状态机接力完成的流水线：网卡先把帧写入主存，内核再批量封装为 `sk_buff`。`sk_buff` 用控制头与数据区分离、四指针移动实现协议栈内零拷贝；高负载下的丢包与抖动，根因通常落在 Ring Buffer 溢出、软中断不均与单核瓶颈。

## 前言

在终端里看 `eth0` 的收包计数，很容易误以为数据包是「内核从网卡读出来」的。真实方向相反：网卡通过 DMA 主动把帧写入主存，内核只在描述符环上确认并批量消费。这个方向差异，决定了丢包发生在哪一层、延迟抖动由谁放大，以及 `ethtool` 与 `/proc/net/softnet_stat` 到底在看什么。

本文沿一条物理链路推进：DMA 写入 → 硬中断 → NAPI 批量轮询 → `sk_buff` 封装 → 多队列分发。每一段只回答三个问题：控制权在谁手里，状态保存在哪，失败时先丢什么。

> **核心命题卡**
> - **核心问题**：一个以太网帧从网卡到达用户态 `socket`，控制权与数据所有权如何在硬件、中断、软中断和 `sk_buff` 之间转移？丢包与抖动最常在哪一环被放大？
> - **核心判断**：收包主路径是「硬件 DMA 写主存 + 内核描述符环消费 + NAPI 批量轮询」，不是内核逐包主动读取；协议栈内的零拷贝来自 `sk_buff` 的指针移动，而不是数据搬移被魔法消除。
> - **适用边界**：以主流 x86_64 服务器网卡、NAPI 驱动与 Linux 5.x+ 为背景；DPDK/AF_XDP 等完全旁路内核协议栈的路径不在本文范围。
> - **跳读索引**：DMA 与描述符环 → §1；NAPI 状态机 → §2；Ring Buffer 丢包点 → §3；`sk_buff` 零拷贝 → §4；多队列与 RSS/RPS/RFS → §5；判据回溯 → 总结。

---

## §1 收包是硬件 DMA 与内核描述符环的接力，不是内核主动读取

一个以太网帧进入主机，硬件侧只做三件事：把模拟信号变成比特流、用 DMA 把帧写进主存、用中断通知 CPU。真正决定吞吐与丢包的，是这三步之后内核如何接住这批数据。

![图 1 · 收包全景：从网卡 DMA 到 NAPI 软中断轮询](../../../public/images/kernel-rx-ring-buffer-dma.svg)

> **图 1**：数据从网卡到内核的第一段由硬件主导——DMA 先写主存，中断只负责通知；内核的消费节奏则交给 NAPI 与 Ring Buffer 共同约束。

### 1.1 硬件只负责三件事：收帧、DMA 写主存、发中断

1. **PHY 与 MAC 收帧**：PHY 把线路上的模拟信号还原为数字比特流，MAC 校验以太网 FCS，畸变帧在进入主存前就被丢弃。
2. **DMA 写主存**：网卡按驱动预先配置的 RX Ring 描述符地址，经 PCIe 把帧直接写入主机 RAM，CPU 不参与逐字节搬运。
3. **硬中断通知**：DMA 完成后，网卡以 MSI-X/MSI 中断告诉内核「RX 环里有新描述符」，把消费权交给软件。

---

## §2 中断风暴的物理死局，只能用「中断引路、轮询干活」破解

在 Linux 2.4 之前，收包是纯硬件中断驱动：每到一个包就触发一次中断。百兆时代包速率尚在 CPU 可承受范围；到了万兆线速，按最小帧折算的包速率会进入千万 PPS 量级。

若仍逐包中断，CPU 会把大量时间花在保存现场与切换中断上下文上，形成所谓中断风暴，用户态任务被持续挤压。NAPI 的设计不是取消中断，而是让中断只负责把轮询器叫醒。

![图 2 · NAPI 的硬中断合并与软中断轮询状态转换](../../../public/images/kernel-napi-interrupt-polling-transition.svg)

> **图 2**：NAPI 用「首包中断 + 批量轮询 + 低负载回退」把中断频率与包速率解耦；预算耗尽或队列清空时，状态机才决定何时重新打开硬中断。

### 2.1 NAPI 的三条不变量：首包引路、预算消费、动态回退

1. **中断引路，轮询干活**：第一个包触发硬中断拉起 NAPI，随后立即关闭该队列的硬中断，后续包由软中断批量取走。
2. **预算制消费**：`net_rx_action()` 每轮只处理有限预算（`net.core.netdev_budget`，常见默认值为 300 或 64，取决于内核版本），避免网络软中断饿死用户态线程。
3. **动态回退**：低负载时处理完即重新打开硬中断以压低时延；高负载时保持轮询，用批量摊薄每包的中断成本。

预算与 `netdev_budget_usecs` 共同构成数量与时间双上限。调大预算能提升吞吐，但会拉长单次软中断占用，需要结合业务尾延迟一起看。

---

## §3 Ring Buffer 是描述符环而不是数据池，溢出点决定丢包语义

Ring Buffer 常被误解为「存包的内存池」。它实际是一组描述符指针：每个描述符指向一块可被 DMA 写入的物理内存，硬件与驱动各自维护游标，形成单生产者单消费者队列。

### 3.1 硬件写、驱动读：两个游标撑起无锁环

- 驱动初始化时申请一段连续物理内存作为描述符数组（如 4096 个 `struct rx_desc`），并把每项的 DMA 地址登记给网卡。
- 每个描述符包含 64 位 DMA 地址与状态位（Ready/Done）；网卡写指针前进表示「已写入」，驱动读指针前进表示「已回收」。
- 单生产者单消费者模型让两侧无需加锁，但任何一侧长期落后，环满后新帧只能被硬件丢弃。

### 3.2 丢包排查：先看 Ring 上限，再看软中断预算

突发流量下，若软中断消费速度低于 DMA 写入速度，Ring 会在很短的突发窗口内被填满，新帧被网卡直接丢弃（Overruns/RX Drop）。排查顺序应反过来：先确认硬件环是否被人为配小，再看软中断是否被预算或 CPU 争用卡住。

```bash
# 不变量：环满丢包发生在网卡侧，backlog 溢出丢包发生在协议栈侧，二者不可混为一谈

# 1. 检查当前网卡 Ring Buffer 配置与硬件物理上限
$ ethtool -g eth0
Ring parameters for eth0:
Pre-set maximums:
RX:     4096
TX:     4096
Current hardware settings:
RX:     512    <-- 许多默认配置偏小，高并发下更容易丢包
TX:     512

# 2. 将 Ring Buffer 扩大到硬件物理极限（示例为 4096）
$ sudo ethtool -G eth0 rx 4096 tx 4096

# 3. 监控 Linux 软中断健康状态：/proc/net/softnet_stat
# 每一行代表一个 CPU 核心，十六进制输出：
# - 第 1 列 (total_packets)：该 CPU 累计处理的数据包总数
# - 第 2 列 (squeezed_events)：软中断预算用尽被迫让出 CPU 的次数 (持续增长说明 netdev_budget 过小)
# - 第 3 列 (dropped_packets)：因 netdev_max_backlog 队列已满而被丢弃的包数 (应保持为 0)
$ awk '{printf "CPU%d: processed=%d squeezed=%d dropped=%d\n", NR-1, strtonum("0x"$1), strtonum("0x"$2), strtonum("0x"$3)}' /proc/net/softnet_stat
CPU0: processed=24901840 squeezed=4120 dropped=0
CPU1: processed=25184021 squeezed=3980 dropped=0

# 4. 调优软中断轮询预算与待处理队列深度（按业务尾延迟权衡）
$ sudo sysctl -w net.core.netdev_max_backlog=10000
$ sudo sysctl -w net.core.netdev_budget=600
$ sudo sysctl -w net.core.netdev_budget_usecs=4000
```

| 观测点 | 直接含义 | 先怀疑什么 |
| --- | --- | --- |
| `ethtool -S <if>` 的 miss/drop 计数 | 网卡侧未能把帧放入 Ring 或 DMA 缓冲 | RX Ring 过小、软中断长期跟不上 |
| `/proc/net/softnet_stat` 第 3 列 | `netdev_max_backlog` 队列满 | backlog 过小或协议栈消费慢 |
| `/proc/net/softnet_stat` 第 2 列 | 软中断预算耗尽被迫让出 CPU | `netdev_budget` 过小或单核过载 |

> **表 1**：三个丢包观测点对应不同队列，先定位丢在哪一段，再决定扩环、调预算还是做多队列分流。

---

## §4 `sk_buff` 用控制头与数据区分离，把协议栈穿梭降为指针移动

NAPI 从 Ring 取出的原始帧不会整块复制进协议栈，而是被封装为 `struct sk_buff`（SKB）。SKB 的设计目标只有一个：让同一份数据在 L2/L3/L4 之间移动时，只改元数据，不搬字节。

![图 3 · sk_buff 控制头与数据区的双内存布局](../../../public/images/kernel-sk-buff-memory-layout.svg)

> **图 3**：控制头保存协议栈需要的元数据与四个游标，数据区保存真实字节流；`push/pull/put` 只移动游标，因此跨层封装与解封装不需要复制载荷。

### 4.1 控制头存元数据，数据区存字节流

1. **控制头**：从 `skbuff_head_cache` Slab 分配，x86_64 典型配置约 230 字节（随内核配置与架构浮动），含链表指针、设备、Socket 与四个游标。
2. **四个游标**：`head` 是缓冲区起点，`data` 是当前协议载荷起点，`tail` 是有效载荷终点，`end` 是缓冲区终点。
3. **数据区**：连续物理页，承载实际帧字节；可被多个 SKB 通过引用计数共享。

### 4.2 四指针操作：封装与解封装都不搬数据

```c
// 不变量：以下操作只移动游标或增加引用计数，均不复制数据区字节
// Linux 内核 SKB 核心操作函数 (include/linux/skbuff.h)

// 1. skb_push(): 在头部预留区扩展空间 (用于下层协议封装)
// data 指针向低地址移动 len 字节，完全零内存拷贝！
static inline unsigned char *skb_push(struct sk_buff *skb, unsigned int len) {
    skb->data -= len;
    skb->len  += len;
    return skb->data;
}

// 2. skb_pull(): 剥离外层协议头 (用于向上层协议交付)
// data 指针向高地址移动 len 字节，跳过 IP/TCP 头
static inline unsigned char *skb_pull(struct sk_buff *skb, unsigned int len) {
    skb->len  -= len;
    return skb->data += len;
}

// 3. skb_put(): 在尾部追加载荷数据 (tail 指针向高地址移动)
static inline unsigned char *skb_put(struct sk_buff *skb, unsigned int len) {
    unsigned char *tmp = skb_tail_pointer(skb);
    skb->tail += len;
    skb->len  += len;
    return tmp;
}

// 4. skb_clone(): 零拷贝克隆
// 仅重新分配一个 sk_buff 元数据头，共享同一个底层数据区，数据区引用计数 dataref++
struct sk_buff *skb_clone(struct sk_buff *skb, gfp_t gfp_mask);
```

`skb_clone()` 只复制控制头并递增数据区引用计数，因此克隆后修改元数据互不影响，但修改数据区前必须先做写时复制。这条边界是多播、抓包与转发路径安全共享 SKB 的前提。

---

## §5 多队列与 RSS 把软中断摊到多核，RPS/RFS 只是软件兜底

如果所有网卡中断都落在 CPU 0，软中断使用率（`si`）很快会被打满，整机网络被单核卡住。解决方向不是让软中断跑得更快，而是把队列和中断拆到多个核上。

![图 4 · 硬件多队列、RSS 与 RPS/RFS 软件分流](../../../public/images/kernel-multiqueue-rss-rps-steering.svg)

> **图 4**：RSS 在网卡硬件侧按四元组哈希分流，是首选；硬件不支持多队列时，才用 RPS/RFS 在软件侧补位，代价是跨核唤醒与缓存亲和性下降。

### 5.1 RSS 用四元组哈希把同一条流钉在同一个队列

- 网卡解析源/目的 IP 与端口，经 Toeplitz 哈希映射到某个 RX 队列。
- 每个队列通过独立 MSI-X 中断绑定到不同 CPU，形成硬件级并行。
- 同一条流始终落到同一队列，避免乱序；代价是流数量远小于队列时，负载可能不均。

```bash
# 不变量：每个 TxRx 队列的中断计数应主要落在绑定的 CPU 上；单核持续偏高说明 RSS/IRQ 亲和性没有配好
$ cat /proc/interrupts | grep eth0
 125:  142039402          0          0          0   PCI-MSI-Edge  eth0-TxRx-0
 126:          0  139402941          0          0   PCI-MSI-Edge  eth0-TxRx-1
 127:          0          0  145029301          0   PCI-MSI-Edge  eth0-TxRx-2
 128:          0          0          0  141094022   PCI-MSI-Edge  eth0-TxRx-3
```

| 机制 | 执行位置 | 解决的问题 | 主要代价 |
| --- | --- | --- | --- |
| RSS | 网卡硬件 | 多队列硬件分流，天然多核并行 | 需网卡支持；流少时队列负载可能不均 |
| RPS | 内核软件 | 无多队列时把软中断分到其他 CPU | 跨核 IPI 与缓存失效开销 |
| RFS | 内核软件 | 按应用所在 CPU 把包送到同核，提升缓存命中 | 需维护流表，配置不当会增加开销 |

> **表 2**：RSS 是硬件首选项，RPS/RFS 是软件补位；三者都只能改善分流，不能消除协议栈本身的单流成本。

---

## 总结与重点回溯

回到开头的问题：收包路径的每一段都在转移「谁拥有这批数据」。硬件用 DMA 把数据写进主存，中断只负责通知；NAPI 用预算把中断频率与包速率解耦；Ring Buffer 用游标管理所有权；`sk_buff` 用指针移动代替载荷复制；多队列再把软中断摊到多核。

因此，排查丢包与抖动时不要只盯协议栈。先确认环是否够大、软中断是否跟得上、队列是否被正确绑核，再讨论 `sk_buff` 与协议处理的开销。下表把全文判据压缩成一张可回查的索引。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 收包由 DMA 写入触发，不是内核逐包读取 | 适用于 NAPI 驱动；完全旁路内核的 AF_XDP/DPDK 不在此模型内 | §1 | 图 1 |
| NAPI 用「首包中断 + 预算轮询」化解中断风暴 | 预算过小会限制吞吐，过大则拉长单次软中断占用 | §2 | 图 2 |
| Ring Buffer 满时丢包发生在网卡侧 | 环容量受硬件上限约束；盲目扩环不能替代提升消费速度 | §3 | 表 1 |
| `/proc/net/softnet_stat` 第 3 列非零表示 backlog 溢出 | 与网卡侧 overrun 是不同队列，需分开定位 | §3 | 表 1 |
| `sk_buff` 的 push/pull/put 只移动游标 | 修改共享数据区前必须先做写时复制 | §4 | 图 3 |
| RSS 把同一条流固定到同一队列 | 需网卡多队列与正确 IRQ 亲和性；流少时负载可能不均 | §5 | 图 4、表 2 |
| RPS/RFS 只能软件补位 | 跨核唤醒与流表维护会带来额外开销 | §5 | 表 2 |
| 多核分流不消除单流协议栈成本 | 单条大流仍受单核软中断与协议处理上限约束 | §5 | 图 4 |

---

## 参考资料

- Linux 内核文档：NAPI——中断与轮询混合的收包模型，<https://docs.kernel.org/networking/napi.html>
- Linux 内核文档：sk_buff——套接字缓冲区结构与生命周期，<https://docs.kernel.org/networking/skbuff.html>

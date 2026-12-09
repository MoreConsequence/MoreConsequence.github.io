---
title: "Linux 流量控制 TC qdisc HTB 与 BBR 联动调优"
description: "深入 Linux 流量控制（TC）的物理本质：从 qdisc 排队规则体系、HTB 分层令牌桶多租户限速与带宽借调，到 Fair Queueing (fq) 高精度时间戳起搏与 Google BBR 算法联动缓解 Bufferbloat 的全景实践。"
publishedAt: "2026-08-30"
updatedAt: '2026-12-07'
tags: ["Linux内核", "流量控制", "TC", "qdisc", "HTB", "BBR", "网络调优"]
draft: false
featured: true
series: "Linux 内核网络与 eBPF 性能工程"
---

**TL;DR：** Linux 出口流量的物理本质，是在网卡 TX Ring 之前维护的一套分层排队与整形状态机：`qdisc` 决定排队与丢弃，`Class` 划分带宽层级，`Filter` 把报文送入对应类别。HTB 用 `rate` 保底、`ceil` 借调，在多租户间复用空闲带宽；当 TCP 突发将交换机缓冲填满时，排队时延会抬升为 Bufferbloat。生产调优的关键组合，是把默认 qdisc 换成 `fq` 做时间戳起搏，并让 BBR 依据瓶颈带宽与最小 RTT 控制发送节奏。

## 前言

应用调用 `send()` 之后，数据并不会直接落到网卡；它要先穿过内核的流量控制子系统，排队、分类、整形，再被驱动取走。单机单流时，这层几乎透明；一旦多租户共享出口，或用长肥管道跑单连接，排队位置与发送节奏就会直接决定时延和公平性。

本文沿「qdisc 抽象 → HTB 分层借调 → Bufferbloat 成因 → fq 起搏 → BBR 联动」的因果链展开：先说明 TC 的三类对象各自承诺什么，再给出可落地的 HTB 脚本，最后解释为什么 `fq` 与 BBR 必须成对使用。

> **核心命题卡**
> - **核心问题**：如何在同一条出口链路上，同时实现多租户带宽保底与弹性借调、抑制 TCP 突发造成的排队膨胀，并让拥塞控制算法获得可用的发送节奏？
> - **核心判断**：TC 的能力边界由「排队点位置」决定。HTB 解决类别间的带宽分配，`fq` 解决单流内部的发送时间分布；BBR 只负责估算瓶颈带宽与 RTT，若底层 qdisc 不能按时间戳起搏，其模型精度就会退化。
> - **适用边界**：面向 Linux 主机出口整形与单机拥塞控制调优；交换机内部的 Bufferbloat 需要 AQM（如 CoDel）或端到端配合，单靠主机 `fq` 无法约束其他设备的队列。
> - **跳读索引**：TC 三类抽象 → §1；HTB 分层与脚本 → §2；Bufferbloat 与 fq 起搏 → §3；BBR 联动与 sysctl → §4；系列全景 → §5；判据回溯 → §末。

---

## §1 为什么出口必须先经过 qdisc：排队点决定时延与公平性

应用调用 `send()` 后，数据经 TCP 封装进入设备层，但内核不会立刻把它推给网卡驱动。出口路径上先有一层可替换的排队调度器：它决定哪些包先走、哪些包等待、哪些包直接丢弃。排队点放在这里，意味着带宽分配与延迟控制都发生在同一处，而不必改动上层协议栈。

![图 1 · Linux 流量控制体系：qdisc 排队规则、HTB 分层令牌桶与 Class 树](../../../public/images/tc-qdisc-htb-architecture.svg)

> **图 1**：TC 以 qdisc 为挂载点、Class 为层级、Filter 为分流器；三者共同决定出口报文的排队顺序与带宽归属。

TC 体系由三类对象构成：

1. **qdisc（Queueing Discipline，排队规则）**：挂在网络接口上的调度引擎，决定数据包的排队、重排、延迟发送或丢弃；分无类（`pfifo_fast`、`fq_codel`、`fq`）与有类（`HTB`、`CBQ`、`HFSC`）。
2. **Class（类别）**：仅存在于有类 qdisc 的树状节点，每个节点可配置独立的 `rate`、`ceil` 与 `prio`。
3. **Filter（过滤器）**：按 IP 地址、端口、TOS 标记或 eBPF 字节码，把出向报文路由到指定 Class。

无类 qdisc 只处理一个队列的调度，适合整机统一策略；有类 qdisc 先分层再调度，才具备按租户分配带宽的能力。HTB 属于后者，它的价值不在限速本身，而在把保底与借调拆成两个可独立配置的参数。

---

## §2 HTB 如何用 rate 与 ceil 在保底和借调之间取平衡

多租户出口的核心诉求不是把每个租户限死，而是「保底不被抢、空闲可借用、拥塞能收回」。HTB 用令牌桶把这三个动作拆成两个参数：`rate` 定义长期保底，`ceil` 定义向上借调的速率上限。

### 2.1 三个参数的物理语义

- **`rate`（保证带宽）**：该类别在父节点拥塞时仍能获得的最小服务速率；
- **`ceil`（借调上限）**：父节点有余量时，该类别最多可借到的速率；
- **`burst`（令牌桶容积）**：允许单次突发通过的字节数，过小会压吞吐，过大会放大排队。

借调并非无条件：只有当同级其他 Class 未用满自己的 `rate` 时，空闲令牌才会被重新分配。因此 `Σ rate ≤ 父 Class rate` 是 HTB 配置必须守住的不变量；一旦超配，保底承诺在拥塞时就会互相抵消。

| Class | 角色 | `rate` | `ceil` | `prio` |
| --- | --- | --- | --- | --- |
| `1:10` | 核心在线业务 | 7 Gbit | 10 Gbit | 1 |
| `1:20` | 离线日志/备份 | 1 Gbit | 3 Gbit | 2 |

> **表 1**：HTB 先兑现每个 Class 的 `rate`，再允许其在父节点余量内借到 `ceil`；`prio` 只影响同一父节点下的抢占顺序，不改变保底额度。

### 2.2 生产级 HTB 分层限速脚本

假设服务器拥有 10Gbps 网卡，需要把在线业务与离线备份隔离。下面的脚本先清空历史 qdisc，再建立根 Class、两个叶子 Class 与一条按端口分流的 Filter：

```bash
# 不变量：重复执行前先清空 root，避免旧 qdisc 句柄冲突
$ sudo tc qdisc del dev eth0 root 2>/dev/null

# 不变量：根 qdisc 句柄固定为 1:，后续 Class 均挂在该命名空间下
$ sudo tc qdisc add dev eth0 root handle 1: htb default 20

# 不变量：根 Class 的 rate 是全部子 Class 保底之和的上界
$ sudo tc class add dev eth0 parent 1: classid 1:1 htb rate 10gbit ceil 10gbit

# 不变量：核心业务保底 7G，借调上限不超过根 Class 的 10G
$ sudo tc class add dev eth0 parent 1:1 classid 1:10 htb rate 7gbit ceil 10gbit prio 1

# 不变量：离线业务保底 1G，借调上限 3G，避免挤占核心业务余量
$ sudo tc class add dev eth0 parent 1:1 classid 1:20 htb rate 1gbit ceil 3gbit prio 2

# 不变量：443 端口流量必须命中 1:10；未命中流量落到 default 指定的 1:20
$ sudo tc filter add dev eth0 protocol ip parent 1:0 prio 1 u32 \
    match ip dport 443 0xffff flowid 1:10
```

---

## §3 Bufferbloat 为何发生：突发、深缓冲与丢包反馈的错位

传统 TCP 拥塞控制（如 CUBIC）按拥塞窗口发送：窗口允许多少，就在一个 RTT 内尽量把多少包推出去。这种突发在浅缓冲链路上问题不大，但遇到深缓冲的交换机或家用路由器，就会把「带宽够不够」误判成「队列有多长」。

### 3.1 排队时延是怎样被放大的

- 一个拥塞窗口内的多个数据包几乎同时到达瓶颈设备；
- 出口带宽有限，超出服务速率的包被迫进入 FIFO 缓冲排队；
- 队列越长，报文在途时间越久，RTT 随之抬升；
- 缓冲最终溢出丢包，CUBIC 把丢包当作拥塞信号，窗口腰斩，吞吐随之震荡。

问题不在缓冲存在，而在缓冲过深且没有主动管理。深缓冲吸走了本应触发的拥塞信号，让发送端在排队已经很长时仍继续加窗；这就是 Bufferbloat 的因果闭环。

![图 2 · Fair Queueing 匀速起搏与 Google BBR 拥塞控制联动](../../../public/images/tc-fq-pacing-bbr-synergy.svg)

> **图 2**：`fq` 在本地出口按最早允许发送时间摊薄突发，BBR 则用瓶颈带宽与最小 RTT 估算发送节奏；两者配合才能让队列长度稳定在可控区间。

### 3.2 fq 如何用时间戳把突发摊薄

`fq`（Fair Queueing）由 Linux 网络子系统维护者 Eric Dumazet 实现，核心不是多开几个队列，而是给每个包一个可控的离队时间：

1. **流哈希分桶**：按五元组把连接散列到多个子队列，避免大象流长期占住单一 FIFO，饿死短连接。
2. **最早离队时间（EDT）**：内核在 `skb->tstamp` 上写入最早允许发送时间，`fq` 用红黑树与高精度定时器按时间顺序出队，把成串突发摊成均匀间隔。
3. **与拥塞控制解耦**：`fq` 只负责「何时发」，不决定「发多少」；发送量仍由 TCP 拥塞窗口与 pacing rate 决定。

这解释了为什么只换 qdisc 不够：如果拥塞控制仍按窗口一次性灌包，`fq` 只能把排队位置从交换机挪到本机；只有发送端也按 pacing rate 限速，队列才不会重新堆积。

<div class="interactive-sandbox" data-sandbox="tc-pacing"></div>

---

## §4 BBR 为何依赖 fq：没有时间戳起搏，带宽模型就会失真

Google 提出的 BBR（Bottleneck Bandwidth and RTT）不再把丢包当作主要拥塞信号，而是持续估计两个量：链路能交付的最大速率 `BtlBw`，以及往返时延的最小值 `RTprop`。两者的乘积给出带宽时延积，也就是管道里能装多少数据。

$$\text{BDP} = \text{BtlBw (瓶颈带宽)} \times \text{RTprop (最小物理时延)}$$

BBR 的发送节奏由 pacing rate 控制，而 pacing 需要底层 qdisc 按时间戳把包均匀送出。若仍使用默认 `pfifo_fast`，内核没有可用的高精度起搏通道，BBR 只能退回到依赖 TCP 突发的粗粒度发送，模型估计容易被自身排队污染。

| 组合 | 发送节奏 | BBR 模型可用性 | 主要风险 |
| --- | --- | --- | --- |
| BBR + `pfifo_fast` | 依赖拥塞窗口突发 | 低 | 自身排队污染 RTT 采样 |
| BBR + `fq` | 按 `skb->tstamp` 起搏 | 高 | 需确认驱动与定时器精度 |
| CUBIC + `fq_codel` | AQM 主动丢包 | 不适用 | 丢包信号与低延迟目标冲突 |

> **表 2**：BBR 的收益依赖底层能否按时间戳发送；`fq` 提供起搏通道，`pfifo_fast` 只能把突发交给驱动。

### 4.1 生产级内核参数模板

下面的模板把默认 qdisc、拥塞控制与缓冲区上限一起固化。前三项是 BBR 生效的必要条件，后三项用于避免接收窗口成为长肥管道的瓶颈：

```bash
# /etc/sysctl.d/99-network-performance.conf

# 不变量：所有新建接口默认使用 fq，BBR 才有时间戳起搏通道
net.core.default_qdisc = fq

# 不变量：拥塞控制切到 BBR；需先确认 tcp_bbr 模块可加载
net.ipv4.tcp_congestion_control = bbr

# 不变量：收发缓冲上限必须不小于链路 BDP，否则窗口会被本机截断
net.ipv4.tcp_rmem = 4096 87380 67108864
net.ipv4.tcp_wmem = 4096 65536 67108864

# 不变量：tcp_mem 以页为单位，三个水位依次为 min / pressure / max
net.ipv4.tcp_mem = 786432 1048576 1572864

# 不变量：窗口缩放与 SACK 是长肥管道吞吐的基础能力
net.ipv4.tcp_window_scaling = 1
net.ipv4.tcp_sack = 1

# 不变量：TFO 客户端与服务端同时开启（3 = 1 | 2）
net.ipv4.tcp_fastopen = 3
```

---

## §5 从收包到出口：五篇机制如何拼成一张内核数据面

单看 TC，容易把它误解成限速工具。把视角拉回整条出口链路，才会发现它只是数据面调度的一环：驱动从 TX Ring 取包，TC 在取包前决定顺序，网卡再按 DMA 描述符发送。

![图 3 · Linux 出口发包全链路：从 Socket 写入、TC 调度到网卡 TX DMA](../../../public/images/kernel-linux-network-egress-full-pipeline.svg)

> **图 3**：出口路径上，Socket 写入、TCP 封装、qdisc 排队与驱动 TX DMA 依次衔接；TC 的调度结果最终体现为网卡取包的先后顺序。

本系列五篇分别拆开了这条链路上的五个关键机制：

1. **物理收包（DMA & NAPI）**：以自适应轮询化解高包速率下的中断压力；
2. **微型沙箱（eBPF & JIT）**：以 Verifier 做安全证明、JIT 生成机器码，让内核具备可编程性；
3. **极速旁路（XDP & AF_XDP）**：在驱动层用裸内存指针就地决议，缩短收包路径；
4. **深度观测（Kprobe & Off-CPU）**：用断点与调度器探针定位阻塞，而不只看 CPU 在忙什么；
5. **出口调度（TC & fq/BBR）**：用 HTB 分配带宽、用 fq 起搏摊薄突发。

![图 4 · Linux 内核网络与 eBPF 全景架构图谱：从驱动层到 L7 应用协议栈](../../../public/images/kernel-network-ebpf-comprehensive-map.svg)

> **图 4**：把五篇的机制放回同一张分层图，可以看到收包、旁路、观测与出口调度分别位于数据面的不同切面，彼此通过 skb 生命周期与内核钩子衔接。

这也解释了本文的边界：TC 能约束本机出口的排队与发送节奏，却不能替代交换机的 AQM，也无法修复应用层一次写入过大造成的突发。把 qdisc、拥塞控制与缓冲区参数放在一起看，调优才有完整的因果链。

---

## 总结与重点回溯

TC 调优的本质，不是记住几条 `tc` 命令，而是先确认瓶颈排队点在哪里：若拥塞发生在本机出口，HTB 决定谁分到多少带宽，`fq` 决定每个包何时离开；若拥塞发生在上游交换机，主机侧只能通过 pacing 与拥塞控制减少自身注入，无法替别人清空队列。

把全文判断压缩成一张表，便于从结论反查正文与图表：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 出口整形必须落在 qdisc 层 | 只能约束本机发送；无法管理上游设备队列 | §1 | 图 1 |
| HTB 以 `rate` 保底、`ceil` 借调 | `Σ rate ≤ 父 Class rate`；超配会使保底失效 | §2 | 表 1 |
| `burst` 过小压吞吐、过大放大排队 | 需按链路速率与定时器精度校准 | §2 | 表 1 |
| Bufferbloat 来自深缓冲与突发叠加 | 队列位于瓶颈设备；浅缓冲链路不显著 | §3 | 图 2 |
| `fq` 用 `skb->tstamp` 摊薄突发 | 需要高精度定时器与驱动配合 | §3 | 图 2 |
| BBR 依赖底层 pacing | `pfifo_fast` 无法按时间戳发送 | §4 | 表 2 |
| `fq` + BBR 必须成对配置 | 需加载 `tcp_bbr` 且缓冲区覆盖 BDP | §4 | 表 2、代码块 |
| 主机调优不能替代端到端 AQM | 跨设备拥塞需交换机或端到端协议配合 | §5 | 图 3、图 4 |

一句话收束：**先定位排队点，再分配带宽，最后控制发送节奏；顺序颠倒，参数越多越乱。**

## 参考资料

- Cardwell et al.，BBR: Congestion-Based Congestion Control (ACM Queue)——BBR 的模型与实测，<https://queue.acm.org/detail.cfm?id=3022184>
- man7.org：tc(8)——流量控制命令与 qdisc 接口，<https://man7.org/linux/man-pages/man8/tc.8.html>
- Linux 内核文档：netdev QDisc——队列规程框架，<https://docs.kernel.org/networking/netdevices.html>

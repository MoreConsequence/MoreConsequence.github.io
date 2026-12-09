---
title: "Perf Buffer 到 BPF Ring Buffer 无锁事件通道设计"
description: "深入 Linux 内核 kernel/bpf/ringbuf.c 源码，拆解从 Per-CPU Perf Event Array 到跨 CPU 共享 BPF Ring Buffer 的演进机理。详解 MPSC 无锁环形队列、双重虚拟内存映射（Double Mmap）、内存屏障与零拷贝状态机。"
publishedAt: "2026-09-19"
updatedAt: '2026-12-07'
tags: ["Linux内核", "eBPF", "无锁队列", "内存屏障", "系统编程", "性能工程"]
draft: false
featured: false
series: "Linux 内核网络与 eBPF 性能工程"
---

**TL;DR：** Linux 5.8 引入的 `BPF_MAP_TYPE_RINGBUF` 用一条全核共享的 MPSC 环形队列，替换 Perf Event Array 的 Per-CPU 隔离模型。它把缓冲区内存从随核数线性膨胀压回常数级，用双重虚拟内存映射消除回绕分片拷贝，再以 8 字节头部和 acquire/release 屏障维持跨核因果序。代价是消费者必须停等在未提交槽位之前，单环写满时所有 CPU 共享同一个丢包域。

## 前言

Perf Buffer 常被当作 eBPF 事件通道的默认答案。它的 Per-CPU 设计让每个核心只写自己的环形队列，写入路径不需要跨核锁；但在 128 核服务器上，内存、文件描述符和排序责任都会随 N 线性增长。

BPF Ring Buffer 走的是相反方向：把所有生产者压进一条共享 MPSC 队列，用全局原子游标分配槽位。收益是把 O(N) 的资源收敛为 O(1)；代价是把每核独立的溢出风险，换成全局的队头阻塞。本文围绕这条取舍展开。

> **核心命题卡**
> - **核心问题**：当事件生产者分布在 N 个 CPU、消费者只有一个用户态 Agent 时，事件通道应在“每核私有”与“全局共享”之间如何取舍？
> - **核心判断**：Ring Buffer 的核心收益不是单次写入更快，而是把内存、唤醒通道与排序点从 O(N) 收敛为 O(1)；代价是局部溢出变成全局队头阻塞，消费者必须为严格因果序让路。
> - **适用边界**：Linux 5.8 及以上；事件需要跨核全局序，且消费者能接受单环共享丢包域。要求单核极致隔离或必须兼容旧内核时，Perf Buffer 仍是兜底。
> - **跳读索引**：旧模型三道硬伤 → §1；共享 MPSC 拓扑 → §2；Double Mmap → §3；Reserve/Submit 与屏障 → §4；生产代码与唤醒节流 → §5；实验边界 → §6。

---

## §1 Perf Buffer 的三道硬伤为何在 128 核上同时放大

`BPF_MAP_TYPE_PERF_EVENT_ARRAY` 的本质是 Per-CPU 单生产者环形队列：每个 CPU 只写自己的 ring，天然避开跨核自旋与缓存行颠簸。问题不在单核写入，而在资源与语义都按 N 份复制。

```text
# 不变量：每个 CPU 只写自己的 perf ring，写入路径没有跨核互斥
BPF Hook 触发
  → 在 eBPF 栈上组装事件结构体
  → bpf_perf_event_output()
  → 内核 memcpy 到当前 CPU 专属 perf ring
  → 唤醒用户态 epoll
  → 用户态持有 N 个 fd，自行归并排序
# 代价：内存、fd 与排序责任都随 N 增长
```

### 1.1 内存为何随核数线性膨胀

设单核环形缓冲区容量为 $S$，CPU 核数为 $N$，Perf Buffer 的固定内存开销是：

$$\text{Memory}_{\text{perf}} = N \times S$$

以 $S = 16\text{ MB}$、$N = 128$ 计算，仅一个探针就要预留 $128 \times 16\text{ MB} = 2\text{ GB}$。这是配置的算术结果，不是压测数字；缓冲区越大、核数越多，越接近这个下界。

更麻烦的是负载倾斜。若网络软中断集中在 CPU 0~7，这 8 个核心的 ring 会在突发流量下先溢出，其余核心的 ring 却长期闲置。Per-CPU 池无法跨核借用，局部打满与全局浪费同时发生。

### 1.2 跨核因果序为何在用户态瓦解

每个 Per-CPU ring 独立推进自己的写指针，内核没有为跨核事件提供单一序列化点。用户态 Agent 只能监听 N 个 fd，再按时间戳做归并排序。

排序本身已经消耗 CPU；更隐蔽的问题是时钟。不同核心的 TSC 存在微小漂移，按时间戳拼接可能制造逆序错觉。因果序本应由内核在分配槽位时确定，却被推迟到用户态事后重建。

### 1.3 栈上限为何把写入变成两次拷贝

eBPF 虚拟机的栈被限制在 512 字节。事件结构体一旦超过这个上限，开发者必须借助 Per-CPU Array Map 作为临时中转，再调用 `bpf_perf_event_output()`。

后者会把数据从栈或临时 Map 复制进 Perf 物理页，形成至少一次完整 `memcpy`。高频追踪下，这次拷贝会持续挤占 L1/L2 数据缓存，也拉长了探针函数在内核中的停留时间。

| 硬伤 | 随什么增长 | 直接后果 | Ring Buffer 的对应改动 |
| --- | --- | --- | --- |
| 固定内存 | CPU 核数 $N$ | 每核一份 ring，$O(N)$ 膨胀 | 全核共享一条 ring，$O(1)$ |
| 事件顺序 | 跨核并发度 | 用户态多流归并，受时钟漂移干扰 | 全局 `producer_pos` 串行分配槽位 |
| 写入拷贝 | 事件大小与频率 | 栈/临时 Map → Perf 页的 `memcpy` | `reserve` 返回槽位指针，就地写入 |

> **表 1**：Perf Buffer 的三类成本分别随核数、并发度与事件频率增长，Ring Buffer 针对每一项改动了资源归属或写入路径。

---

## §2 共享 MPSC 队列如何把内存与排序成本收敛为 O(1)

Linux 5.8 引入的 `BPF_MAP_TYPE_RINGBUF` 把拓扑反过来：所有 CPU 共享同一组物理页，生产者通过一个 64 位原子游标申请槽位，消费者只有一个。

```mermaid
flowchart LR
    %% 不变量：所有生产者竞争同一个 producer_pos，槽位顺序即预留顺序
    subgraph KernelSpace["内核空间 (多生产者 CPU 0..N)"]
        direction TB
        E1["CPU 0: reserve(len)"]
        E2["CPU 1: reserve(len)"]
        AtomicPos["全局原子游标<br/>producer_pos (64-bit)"]
        SharedPages["全 CPU 共享物理页<br/>(单份 16MB)"]
        Submit1["CPU 0: submit()"]
        Submit2["CPU 1: submit()"]

        E1 -->|"atomic64_add"| AtomicPos
        E2 -->|"atomic64_add"| AtomicPos
        AtomicPos -->|"返回指针"| SharedPages
        SharedPages --> Submit1
        SharedPages --> Submit2
    end

    subgraph MemoryMapping["Linux 虚拟内存映射"]
        DoubleMmap["双重连续虚拟内存映射 (Double Mmap)<br/>[Page 0..K-1] 映射至 [0..K] 与 [K..2K]<br/>彻底消除环形回绕 memcpy 惩罚"]
    end

    subgraph UserSpace["用户空间 (单消费者 Agent)"]
        direction TB
        Epoll["单 epoll_fd 阻塞等待唤醒"]
        Consumer["用户态消费者<br/>ring_buffer__poll()"]
        Epoll --> Consumer
    end

    SharedPages <==> DoubleMmap
    Submit1 -.->|"smp_store_release (清除 BUSY)"| DoubleMmap
    Submit2 -.->|"smp_store_release (清除 BUSY)"| DoubleMmap
    DoubleMmap ==>|"smp_load_acquire 零拷贝直读"| Consumer
    Submit1 -.->|"按阈值唤醒"| Epoll
```

> **图 1**：全核共享一条 ring 后，内存与唤醒通道从 O(N) 收敛为 O(1)，但所有 CPU 的槽位顺序被同一个 `producer_pos` 串行化。

共享游标把“谁先写”从完成顺序改成预留顺序。生产者执行原子加法，拿到的返回值就是自己在全局序列中的位置；这把跨核排序从用户态的归并堆，前移为内核中的一次原子操作。

### 2.1 全局游标如何把并发写入排成一条序

`producer_pos` 只增不减，原子加法返回的旧值决定槽位起点。即使 CPU 1 比 CPU 0 更晚开始预留、却更早写完，它在序列中的位置仍然由预留时刻决定。

这条不变量是后续所有机制的基础：消费者只要按 `consumer_pos` 顺序推进，就能还原内核视角的因果序。代价是它不能跳过任何一个尚未提交的槽位。

### 2.2 收益与代价落在同一张表

| 关键特性 | Perf Event Array（`PERF_EVENT_ARRAY`） | BPF Ring Buffer（`RINGBUF`） | 代价或收益来源 |
| :--- | :--- | :--- | :--- |
| **内存拓扑** | Per-CPU 独立环形缓冲区 | 全核共享单一环形缓冲区 | 内存开销从 $O(N)$ 降至 $O(1)$ |
| **128 核内存消耗** | 16MB $\times$ 128 = 2048 MB | 16 MB（恒定） | 按此配置计算约省 99.2% 缓冲区内存 |
| **事件时序保证** | 跨核无序，依赖用户态归并 | 全局物理因果序 | 单一原子 `producer_pos` 串行分配 |
| **内存拷贝次数** | 至少 1 次完整内核 `memcpy` | 0 次（目标物理页就地写） | `reserve` 返回槽位直接指针 |
| **用户态消费接口** | 需对 $N$ 个文件描述符轮询 | 单一 `epoll_fd` | 消除多路复用与线程争用 |
| **内核版本要求** | Linux 4.3+ | Linux 5.8+ | 需现代内核运行时支持 |

> **表 2**：共享拓扑把内存与描述符成本收敛为常数，但把每核独立的溢出域合并成一个全局域。

表 2 的最后一列不是免费收益。共享 ring 把每核独立的溢出域合并成一个全局域：消费者一旦落后，所有生产者会在同一个环上排队；环满时，丢事件也不再局限于某个 CPU。

NUMA 机器上还有一层成本：共享物理页对部分核心是远端内存，跨节点访问延迟高于本地节点。Ring Buffer 换来的是全局序与常数级内存，不是零成本。

---

## §3 双重虚拟内存映射如何消除环形回绕拷贝

环形缓冲区最容易被低估的边界是回绕。假设环大小为 16MB，生产者要在 15.99MB 处写入一个 32KB 事件，这段数据在物理上会被切成尾部和头部两段。

传统实现只有两条路：让消费者做二次拼接拷贝，或在尾部填充空白、禁止跨边界写入。前者增加读路径开销，后者浪费空间，二者都把回绕成本留在了数据通路里。

```mermaid
flowchart LR
    %% 不变量：虚拟区间 [0,2S) 的两半映射到同一组物理页
    subgraph PhysicalMemory["真实物理页 (共 N 页，例如 16MB)"]
        direction TB
        P0["Page 0"]
        P1["Page 1"]
        PN["Page N-1 (物理尾部)"]
    end

    subgraph VirtualMemory["用户态连续虚拟内存空间 (共 2N 页，32MB)"]
        direction TB
        subgraph VPart1["第一区间: [0 .. 16MB)"]
            V0["V-Page 0"]
            V1["V-Page 1"]
            VN["V-Page N-1"]
        end
        subgraph VPart2["第二区间: [16MB .. 32MB)"]
            V0_dup["V-Page N (实为 Page 0)"]
            V1_dup["V-Page N+1 (实为 Page 1)"]
            VN_dup["V-Page 2N-1 (实为 Page N-1)"]
        end
    end

    P0 === V0
    P1 === V1
    PN === VN

    P0 === V0_dup
    P1 === V1_dup
    PN === VN_dup
```

> **图 2**：同一组物理页被映射到两段相邻虚拟地址，跨过环尾的访问在页表层被折回环首，数据通路不再出现分片。

### 3.1 同一组物理页被映射两次

`mmap()` 时，内核保留 $2S$ 的连续虚拟地址，但只分配 $S$ 的物理页；页表把 $[0, S)$ 与 $[S, 2S)$ 都映射到同一组物理页。

于是地址翻译满足：

$$\text{PA} = \text{base} + ((\text{VA} - \text{start}) \bmod S)$$

生产者和消费者看到的始终是一段连续线性地址。跨越 $S$ 时不需要取模分支，也不需要第二次拷贝，MMU 在页表层完成折叠。

### 3.2 平坦寻址的代价边界

Double Mmap 消除的是回绕分片，不是同步成本。它要求 ring 大小按页对齐且通常为 2 的幂，虚拟地址空间要预留两倍；页表项也相应增加。

消费者仍需用掩码把 64 位游标折回环内偏移，仍需用 acquire 语义读取头部。把“地址连续”误当成“无锁读取”，是使用这条通道时最常见的边界误判。

---

## §4 Reserve-Submit 状态机与内存屏障如何保住因果序

Ring Buffer 不使用全局互斥锁。它靠两个 64 位游标和一个 8 字节头部，把“预留、写入、提交”拆成三个可观察状态。

- `producer_pos`：内核维护的全局单调递增生产者游标；
- `consumer_pos`：用户态只读推进的消费者游标；
- 每个槽位头部的 `len`：低 30 位是槽位总长度（含 8 字节头部），高 2 位是 BUSY 与 DISCARD 标志。

### 4.1 8 字节头部如何编码三个状态

```c
/* 不变量：len 的低 30 位是槽位总长度（含 8 字节头部），高 2 位是状态 */
struct bpf_ringbuf_hdr {
    u32 len;     /* 低 30 位：槽位总长度；高 2 位：BUSY / DISCARD */
    u32 pg_off;  /* 内部页偏移与对齐辅助字段 */
};

#define BPF_RINGBUF_BUSY_BIT    (1U << 31)  /* 不变量：reserve 后置位，submit 后清除 */
#define BPF_RINGBUF_DISCARD_BIT (1U << 30)  /* 不变量：标记主动丢弃，消费者跳过 */
#define BPF_RINGBUF_LEN_MASK    (0x3FFFFFFF)/* 不变量：取槽位长度前必须先掩掉高 2 位 */
```

`reserve()` 先推进游标并置 BUSY，`submit()` 在负载写完后清除 BUSY，`discard()` 则清除 BUSY 并置 DISCARD。三者的顺序不能交换：先写负载、后清 BUSY，才能保证消费者看到“未忙”时数据已经完整。

屏障负责把这条顺序变成跨核可见。生产者用 `smp_store_release` 清 BUSY，消费者用 `smp_load_acquire` 读头部；release/acquire 配对后，负载写入不会被重排到标志清除之后。

### 4.2 乱序提交时消费者为何必须停等

```mermaid
sequenceDiagram
    %% 不变量：消费者只在 consumer_pos 处推进，遇到 BUSY 立即停止
    autonumber
    participant BPF as eBPF 程序 (CPU 0)
    participant RB as Ring Buffer 内存
    participant Pos as 全局 producer_pos
    participant User as 用户态消费者 Agent

    BPF->>Pos: bpf_ringbuf_reserve(len=32)
    Note over Pos: 8字节Header + 32字节负载 = 40字节<br/>执行 atomic64_add(40, &producer_pos)
    Pos-->>BPF: 返回槽位起始指针 ptr
    Note over RB: 槽位 Header 写入:<br/>len = 32 | BPF_RINGBUF_BUSY_BIT (置忙)

    rect rgb(240, 248, 255)
        Note over BPF,RB: 零拷贝就地构造数据 (In-Place Construction)<br/>ptr.field_a = 123<br/>ptr.field_b = 456
    end

    alt 正常提交路径
        BPF->>RB: bpf_ringbuf_submit(ptr, flags)
        Note over RB: smp_store_release 清除 BPF_RINGBUF_BUSY_BIT<br/>数据对消费者正式可见
        RB-->>User: 触发 epoll 唤醒 (根据水线与 flags)
    else 异常丢弃路径
        BPF->>RB: bpf_ringbuf_discard(ptr, flags)
        Note over RB: 清除 BUSY 位并打上 BPF_RINGBUF_DISCARD_BIT
        Note over User: 消费者读到该位直接跳过，不做业务处理
    end
```

> **图 3**：提交路径用 release 语义发布数据，丢弃路径用 DISCARD 标记跳过；消费者只在 `consumer_pos` 处推进。

考虑两个槽位的交错：

1. CPU 0 先 `reserve(32)`，拿到 `[0, 40)`，头部置 BUSY；
2. CPU 1 后 `reserve(48)`，拿到 `[40, 96)`，头部同样置 BUSY；
3. CPU 1 先写完并 `submit()`，清除自己的 BUSY；
4. 消费者从 `consumer_pos = 0` 开始读，发现槽位 0 仍为 BUSY；
5. 消费者停止本轮读取，绝不跳过槽位 0 去取已经就绪的槽位 1；
6. CPU 0 提交后，消费者再次被唤醒，按顺序读出两条事件。

第 5 步是设计选择，不是实现缺陷。跳过槽位 0 会让“预留顺序”与“消费顺序”脱钩，全局因果序随之失效。共享 ring 用一次停等，换取一条可验证的全序。

---

## §5 生产代码如何配对预留、提交与唤醒节流

一个典型的 kprobe 写入路径只需要三步：预留槽位、就地填充、提交或丢弃。关键是不在 eBPF 栈上组装大结构体。

### 5.1 reserve 失败必须显式丢弃

```c
// SPDX-License-Identifier: GPL-2.0
#include "vmlinux.h"
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_core_read.h>

// 不变量：事件实例由 reserve 在环形缓冲页内分配，不占 eBPF 栈
struct event {
    u32 pid;
    u32 uid;
    char comm[16];
    u64 timestamp_ns;
};

// 不变量：max_entries 必须是 2 的幂，内核按页映射
struct {
    __uint(type, BPF_MAP_TYPE_RINGBUF);
    __uint(max_entries, 16 * 1024 * 1024);
} events SEC(".maps");

SEC("kprobe/sys_enter_execve")
int trace_execve(struct pt_regs *ctx)
{
    struct event *e;

    // 不变量：reserve 返回环形缓冲页内指针，不是栈副本
    e = bpf_ringbuf_reserve(&events, sizeof(*e), 0);
    if (!e) {
        // 不变量：环满时返回 NULL，事件已丢失，只能计数后返回
        return 0;
    }

    // 不变量：reserve 成功后必须配对 submit 或 discard，否则槽位永久 BUSY
    e->pid = bpf_get_current_pid_tgid() >> 32;
    e->uid = bpf_get_current_uid_gid();
    e->timestamp_ns = bpf_ktime_get_ns();
    bpf_get_current_comm(&e->comm, sizeof(e->comm));

    // 不变量：submit 清除 BUSY，数据从此刻起对消费者可见
    // 可选 BPF_RB_NO_WAKEUP，把唤醒合并到后续批次或定时器
    bpf_ringbuf_submit(e, 0);
    return 0;
}

char LICENSE[] SEC("license") = "GPL";
```

`bpf_ringbuf_reserve()` 在环满时返回 NULL。此时事件已经丢失，正确动作是计数并返回，而不是自旋等待；eBPF 程序没有可睡眠的上下文，重试只会延长探针执行时间。

### 5.2 唤醒节流的三档合同

每次 `submit()` 都唤醒用户态，会让高频小事件把 CPU 耗在中断与上下文切换上。Ring Buffer 提供三个档位，把“何时通知”从数据面剥离出来。

| 机制 | 行为 | 适用场景 | 代价 |
| --- | --- | --- | --- |
| `BPF_RB_NO_WAKEUP` | 提交后不通知 | 高频小事件，等待后续事件搭车唤醒 | 单条事件延迟不可控 |
| `BPF_RB_FORCE_WAKEUP` | 穿透节流立即通知 | 罕见告警、必须即时处理的事件 | 可能打断批处理节奏 |
| 自适应通知 | 消费者忙轮询时跳过唤醒 | 默认路径，兼顾吞吐与延迟 | 依赖内核对消费进度的判断 |

> **表 3**：三种唤醒策略把延迟与 CPU 开销放在不同位置，选择依据是事件频率与可接受的通知延迟。

默认的自适应路径会观察消费者是否处于活跃轮询；若消费者正在忙，内核跳过这次唤醒，让事件等待下一次自然轮询。这个优化减少空唤醒，但不能替代消费者自己的批处理设计。

---

## §6 本地实验证明了什么，又漏掉了什么

仓库中的 `experiments/bpf-ringbuf/ringbuf_sim.py` 用确定性状态机复现了内存膨胀、BUSY 阻断、乱序提交与 DISCARD 跳过四类行为。它是模型验证，不是内核基准。

```bash
# 不变量：脚本只模拟游标与标志位，不加载内核模块，也不产生真实 I/O
python3 experiments/bpf-ringbuf/ringbuf_sim.py
```

以下为脚本输出摘要；以 `#` 开头的行是本文附加的不变量标注，不属于脚本原始输出。

```text
# 不变量：Per-CPU 内存按核数复制，共享环只保留一份
PASS Per-CPU Perf Buffer 内存开销为 128 倍膨胀 | Perf Buffer=2048MB vs RingBuf=16MB
# 不变量：BUSY / DISCARD 位占用 len 的最高两位
PASS Busy 位掩码定义
PASS Discard 位掩码定义
# 不变量：BUSY 位阻止消费者越过未提交槽位
PASS CPU 0 未提交时，消费者被 BUSY 位阻断，读取 0 条 | read=0
# 不变量：提交后按预留顺序消费，而不是按完成顺序
PASS CPU 0 提交后，消费者严格按预留顺序消费两条数据 | read=['CPU0_DATA', 'CPU1_DATA']
PASS Discard 记录被消费者自动跳过，仅返回有效数据 | read=['NORMAL_DATA']
============================================================
ALL CHECKS PASSED: True (Total checks: 6)
============================================================
```

### 6.1 实验支持的结论

- 基于单调游标与 BUSY 位的 MPSC 状态机，可以在无锁条件下维持预留顺序；
- 跨核乱序提交必须让消费者在屏障点停等，否则因果序断裂；
- DISCARD 记录可以被消费者安全跳过，不影响后续事件。

### 6.2 实验不支持的结论

- 不证明真实 NUMA 拓扑下的远端内存延迟与总线争用；
- 不证明共享环在高争用下的缓存行开销低于 Per-CPU；
- 不证明特定内核版本的 `reserve` 实现细节与本文伪代码逐行一致。

在单核隔离或极端写入吞吐的单一维度上，Per-CPU 仍可能胜出。Ring Buffer 的判据是全局序与资源收敛，不是所有场景都更快。

---

## 总结与重点回溯

Perf Buffer 与 Ring Buffer 的分歧，不在“新 API 替代旧 API”，而在事件通道把成本放在哪里：Per-CPU 把成本摊到每核内存与用户态排序，共享环把成本集中到全局游标与队头停等。

选型时先回答三个问题：事件是否需要跨核全序？消费者能否接受单环丢包域？内核版本是否支持 5.8+。三个答案都偏向“是”，Ring Buffer 的 O(1) 资源模型才成立。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| Per-CPU 内存随核数线性增长 | 每核独立缓冲且 N 较大时成立；小核数下差异有限 | §1.1 | 表 1、图 1、`ringbuf_sim.py` |
| 全局序由 `producer_pos` 串行化 | 消费者必须单线程推进，不能并行消费同一环 | §2.1、§4.2 | 图 1、图 3 |
| Double Mmap 消除回绕分片拷贝 | 需 2S 虚拟地址、页对齐与 2 的幂环大小 | §3 | 图 2 |
| BUSY 位阻止越过未提交槽位 | 依赖 8 字节头部与 release/acquire 配对 | §4.1、§4.2 | 图 3、头部源码切片 |
| 共享环把局部溢出变成全局阻塞 | 单消费者、单环；消费者落后时所有生产者排队 | §2.2 | 表 2 |
| 唤醒节流需按事件频率选择 | 高频小事件适合 NO_WAKEUP，告警适合 FORCE | §5.2 | 表 3 |
| 旧内核回退 Perf Buffer | Linux < 5.8 或需要单核隔离时 | §1、§6 | 表 1 |

## 参考资料

1. **Linux Kernel Source Code（`kernel/bpf/ringbuf.c`）** - BPF Ring Buffer 的队列、头部标志与双重映射实现。
2. **Andrii Nakryiko：BPF ring buffer: two years later（2022）** - 设计动机、MPSC 取舍与两年后的使用经验。
3. **LWN.net：BPF ring buffers（2020）** - 双重虚拟内存映射与用户态消费接口的背景说明。
4. **libbpf Documentation（`src/ringbuf.c`）** - `ringbuf__poll`、epoll 包装与唤醒节流接口。

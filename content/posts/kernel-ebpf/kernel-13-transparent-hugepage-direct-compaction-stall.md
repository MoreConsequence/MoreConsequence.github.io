---
title: "Transparent Huge Pages 与 Direct Compaction 卡顿排查"
description: "深度拆解高性能数据库与低延迟系统中的头号隐形性能杀手 Transparent Huge Pages（THP）：为什么 Redis、PostgreSQL、MongoDB 等官方文档第一行就是“强烈建议在操作系统层面禁用 THP”？深入虚拟内存伙伴系统（Buddy System）、2MB 连续物理页碎片化分配失败机制、Direct Compaction 在缺页路径同步抢占 CPU 的物理机理，以及基于 vmstat、eBPF 与 madvise 的生产级避坑调优全景。"
publishedAt: "2026-09-23"
updatedAt: '2026-12-07'
tags: ["Linux内核", "内存管理", "THP", "透明大页", "Direct Compaction", "性能调优"]
draft: false
featured: false
series: "Linux 内核网络与 eBPF 性能工程"
category: "Linux 内核与系统底层工程"
---

**TL;DR：** THP 把 2MB 大页的合并自动化，本意是降低 TLB Miss，却在内存碎片化后把同步 Direct Compaction 塞进业务线程的缺页路径。内核为凑出连续 512 个物理页，持有 `zone->lock` 搬迁页面并广播 TLB Shootdown，尾延迟因此出现不可预测的尖刺；`fork` + CoW 场景还会把单次复制放大到 2MB。低延迟数据库应关闭 THP，依赖大页的推理与超算负载改用 `madvise` 显式启用。

## 前言

Redis、PostgreSQL、MongoDB 的官方调优文档几乎都会写同一句话：生产环境关闭 Transparent Huge Pages。一个以减少 TLB Miss 为目标的硬件加速机制，为什么反而成了低延迟系统的头号嫌疑人？

答案不在“大页好不好”，而在“谁来承担合并成本”。本文沿伙伴系统阶数分配 → 碎片化 → Direct Compaction → CoW 放大 → 可观测性 → 分流调优的因果链，拆开一次普通 `malloc` 如何被内核扩写成可观测的同步停顿。

> **核心命题卡**
> - **核心问题**：THP 为什么会在低延迟系统中触发可观测的停顿，Direct Compaction 与 CoW 分别把成本转移到哪里，生产环境应按什么边界选择 `never`、`madvise` 或静态大页？
> - **核心判断**：THP 的问题不在 2MB 大页本身，而在把“凑连续页”的同步规整放进缺页异常路径；碎片化越重、写越密集，停顿越不可控。把合并时机交还给应用（`madvise`）或彻底关闭（`never`），本质是把不确定性从热路径移走。
> - **适用边界**：面向 x86-64 通用 Linux 与 2MB THP；1GB 大页、ARM64 与不同内核版本的 `defrag` 语义有差异，需按发行版和内核配置复核。
> - **跳读索引**：TLB 收益 → §1；Direct Compaction → §2；CoW 放大 → §3；归因工具 → §4；分流调优 → §5；决策矩阵 → §6；判据回溯 → §末。

---

## §1 大页的收益来自 TLB 覆盖率，而非页表条目本身

THP 的出发点是硬件事实：地址翻译先查 TLB，未命中才走页表遍历。大页真正改变的不是页表项数量本身，而是每条 TLB 条目能覆盖多大区间。

```mermaid
flowchart LR
    subgraph SmallPage["传统 4KB 小页 (TLB 条目数固定)"]
        S1["单项覆盖: 4 KB"]
        S2["最大内存覆盖范围: 1024 × 4KB = 4 MB"]
        S3["面对数十 GB 活跃工作集: TLB 频繁未命中"]
        S1 --> S2 --> S3
    end

    subgraph HugePage["2MB 大页 (TLB 条目数固定)"]
        H1["单项覆盖: 2 MB"]
        H2["最大内存覆盖范围: 1024 × 2MB = 2 GB"]
        H3["面对数十 GB 活跃工作集: 命中率大幅提升"]
        H1 --> H2 --> H3
    end
```

> **图 1**：在 TLB 条目数固定的前提下，2MB 页把单条覆盖放大 512 倍；工作集超过 TLB 覆盖能力时，4KB 分页先出现 Miss 风暴。

图 1 的算术是量级示意，不是某一颗 CPU 的精确规格：条目数不变，页越大，能缓存的热点区间越大。接下来把这份收益与它的代价分开看。

### 1.1 4KB 分页为何先撞上覆盖率上限

以常见服务器 CPU 为例，L1 dTLB 通常只有几十个条目，L2 TLB 也不过千余条。即使按 1536 条计算，4KB 页的覆盖上限也只有约 6MB。

当一个 Redis 实例持有数十 GB 键值对并高频随机读写时，CPU 会频繁遭遇 TLB Miss。每一次未命中都要走一次页表漫步，硬件把时间花在地址翻译而不是业务计算上。

### 1.2 2MB 大页把覆盖范围放大 512 倍

切换为 2MB 大页后，同样 1536 条 L2 TLB 可以覆盖约 3GB。对纯内存密集负载，收益主要来自减少页表漫步，而不是提升内存带宽；具体幅度取决于工作集与访问局部性。

### 1.3 静态 HugeTLB 稳定，THP 却把合并时机交给内核

早期的标准大页（HugeTLBfs）是静态的：系统启动时通过内核参数预留固定物理池，应用必须显式调用 `mmap(MAP_HUGETLB)` 申请。预分配且不可交换，行为稳定。

内核为了不改应用代码也能享受大页红利，引入了透明大页（THP）：由操作系统在后台自动把连续 4KB 页合并为 2MB，并在缺页时尝试分配大页。灾难恰恰始于这套“自动替应用做决定”的机制。

---

## §2 Direct Compaction 的根因是连续页不足，而非内存总量不足

Direct Compaction 的触发条件不是空闲内存少，而是连续物理页不够。伙伴系统按 2 的幂管理空闲块，2MB 大页需要 Order 9 的连续块；机器运行越久，Order 9 越容易被拆散。

> **典型现场**：128GB 内存的 Redis / PostgreSQL 集群，CPU 利用率不高，却每隔数小时出现一次 P99 尖刺；`sys%` 瞬间升高，慢查询日志没有记录，执行 `echo never > /sys/kernel/mm/transparent_hugepage/enabled` 后抖动消失。

```mermaid
flowchart LR
    subgraph Allocation["内存申请"]
        direction TB
        Req["malloc 申请内存 (THP 2MB)"]
        Check{"是否有连续<br/>512 空闲页？"}
        Req --> Check
    end

    subgraph BuddySystem["物理内存碎片分布"]
        direction TB
        Frag["4KB 夹杂已占用与空闲页<br/>(总空闲充足但连续性不足)"]
    end

    subgraph Stall["直接紧缩卡顿风暴 (Direct Compaction)"]
        direction TB
        Fail["分配失败: 触发 defrag=always"]
        Lock["持 zone->lock 自旋锁阻断其它核"]
        Migrate["暴力搬迁 4KB 页拼凑连续空间"]
        TLB_Shoot["广播 TLB Shootdown IPI 中断"]
        Freeze["业务线程陷入同步长尾停顿"]
        Fail --> Lock --> Migrate --> TLB_Shoot --> Freeze
    end

    BuddySystem -.-> Check
    Check --"否 (碎片化)"--> Fail
```

> **图 2**：分配路径在“是否有连续 512 页”处分成两支；碎片化时进入同步规整，代价从分配延迟转移到持有 `zone->lock` 的业务线程。

### 2.1 外部碎片如何让 Order 9 变成稀缺资源

一台连续运行数十天的服务器，伴随着频繁的网络收发、文件读取与进程创建销毁，物理内存会被打得七零八落。

系统总空闲内存可能还有 40GB，但翻遍整个内存区，连一块能容纳连续 512 个物理页的整齐空间都找不到。总空闲量充足，并不等于高阶连续块充足。

### 2.2 `defrag=always` 把规整成本转嫁给业务线程

应用调用简单的 `malloc(1024)` 时，内核因 THP 开启，会在缺页异常流程中尝试分配 Order 9 大页。若连续大页不存在，`/sys/kernel/mm/transparent_hugepage/defrag` 决定系统如何应对：

1. **`defrag=always`（部分发行版曾经的默认值）**：内核立即在当前线程上下文里尝试把大页“挤”出来；
2. **业务线程就地挂起**，进入同步的直接内存紧缩流程；
3. 内核启动双指针扫描：一个从低地址寻找可迁移页，一个从高地址寻找空闲槽位；
4. 内核持有当前 zone 的 `zone->lock`，把仍被其他进程使用的 4KB 页内容复制到新位置，并更新页表；
5. 迁移完成后广播跨核 **TLB Shootdown IPI**，要求各核刷新本地翻译缓存。

### 2.3 一次缺页如何演变成同步停顿

上述工作全部发生在业务线程的缺页路径里。本应几微秒完成的内存分配，会被拉长到毫秒级甚至更久；停顿长度取决于碎片程度、待迁移页数量与内存带宽。

在停顿期间，线程无法处理网络连接或请求，表现为超时、P99 抖动与 `sys%` 抬升。慢查询日志通常抓不到它，因为时间并没有花在数据库执行计划里。

---

## §3 CoW 在大页下放大复制粒度，Redis fork 首当其冲

即使避开 Direct Compaction，THP 仍会通过 `fork` + CoW 放大写入成本。Redis 的 `BGSAVE` 与 AOF 重写都依赖 `fork()`，父子进程先共享物理页，写时才复制。

```mermaid
flowchart LR
    subgraph CoW_4KB["标准 4KB 页机制下的写时复制"]
        F1["用户修改 10 字节字符串"] --> F2["仅复制 1 个 4KB 小页"]
        F2 --> F3["内存复制开销: 4 KB"]
        F3 --> F4["系统平滑，几乎无额外内存开销"]
    end

    subgraph CoW_THP["THP 2MB 大页机制下的写时复制"]
        T1["用户修改 10 字节字符串"] --> T2["必须复制整整 1 个 2MB 大页"]
        T2 --> T3["内存复制开销: 2048 KB (放大 512 倍)"]
        T3 --> T4["内存瞬间耗尽，引发激烈 Page Fault 与 OOM 杀进程"]
    end
```

> **图 3**：CoW 的复制单位是物理页：4KB 页只复制 4KB，THP 下的一次写却触发整个 2MB 大页复制，放大倍数等于页大小之比。

### 3.1 `fork` 只复制被写的物理页

Redis 持久化依赖 Linux 的 `fork()` 系统调用，父子进程分工明确：

- 父进程继续处理客户端读写；
- 子进程遍历全量内存并写入磁盘快照；
- CoW 让子进程先共享父进程物理页，只有父进程修改某个键值时，内核才为被修改页分配新物理页。

### 3.2 2MB 粒度把写放大推到 512 倍

开启 THP 后，父子进程共享的页是 2MB 大页。客户端哪怕只改了一个 10 字节计数器，内核也必须分配并复制整个 2MB 连续物理内存。

复制粒度从 4KB 变成 2MB，比值正好是 512。问题不在 CoW 本身，而在大页把最小复制单位抬高了两个数量级。

### 3.3 快照窗口的内存双倍风险

在高写入并发下，快照窗口的实际内存占用可能接近翻倍。若宿主机没有留下足够余量，内存压力会先表现为激烈 Page Fault，随后触发 OOM Killer 杀掉 Redis。

这不是“THP 让内存泄漏”，而是 CoW 的复制粒度被大页放大后，短时间内需要更多物理页才能维持同一份逻辑数据。

---

## §4 用 vmstat 与 eBPF 把停顿归因到具体内核函数

要把尖刺归因到 THP，不能只看 `sys%` 升高。需要同时观察规整事件计数与内核函数耗时：`/proc/vmstat` 提供累计事件，eBPF 提供延迟分布。

### 4.1 `compact_stall` 是 Direct Compaction 的定罪指标

运行以下命令检查自系统启动以来的累计紧缩事件：

```bash
# 不变量：compact_* 是自启动以来的累计值，需两次采样求差才反映当前速率
grep -E 'compact|thp' /proc/vmstat
```

重点关注以下输出：

- **`compact_stall`**：应用因碎片不足被迫挂起、进入 Direct Compaction 的总次数；生产环境应平稳，若持续增长说明系统正被 THP 挂起；
- **`compact_fail`**：直接紧缩耗费大量时间后仍未拼出 2MB 大页的次数；
- **`thp_fault_fallback`**：尝试分配 2MB 大页失败、回退到 4KB 分配的次数。

### 4.2 `funclatency` 量化 `compact_zone` 的尾部分布

通过 BCC 工具包中的 `funclatency`，可以直接量化内核紧缩函数的执行耗时：

```bash
# 不变量：funclatency 统计函数进入至返回的耗时，-u 指定单位为微秒
funclatency -u 'compact_zone'
```

```text
# 示意输出（非生产实测）：关注长尾桶，而非中位数
     usecs               : count     distribution
         0 -> 1          : 0        |                                        |
         2 -> 3          : 12       |**                                      |
        64 -> 127        : 145      |****************                        |
       512 -> 1023       : 840      |****************************************|
      4096 -> 8191      : 210      |**********                              |
     32768 -> 65535      : 45       |**                                      |
    524288 -> 1048575    : 18       |*                                       | # 长尾桶：秒级区间
```

示例只用于说明分布形态：多数调用落在较短的桶里，但长尾样本可以进入秒级区间。把这类长尾的时间点与上层 P99 尖刺对齐，才能确认停顿来源，而不是把示例数字当成固定生产值。

---

## §5 按工作负载分流 THP 策略，而不是全局一刀切

治理 THP 的关键不是记住一条命令，而是先判断三件事：内存能否预先规划、进程是否依赖 `fork` + CoW、以及是否愿意把大页收益限定在显式声明的区间。

```mermaid
flowchart LR
    Decision{"业务负载形态？"}

    subgraph SolutionA["形态 A: 低延迟/高并发数据库 (Redis/PG/Java)"]
        direction TB
        A1["完全禁用: enabled = never"]
        A2["根除碎片化卡顿与 CoW 膨胀"]
        A1 --> A2
    end

    subgraph SolutionB["形态 B: 科学计算 / AI 推理 (PyTorch/TF)"]
        direction TB
        B1["协同模式: enabled = madvise"]
        B2["配合 defrag = defer + madvise"]
        B3["仅对大张量显式 madvise(MADV_HUGEPAGE)"]
        B1 --> B2 --> B3
    end

    Decision --"低延迟 OLTP / KV"--> SolutionA
    Decision --"内存密集超算 / AI"--> SolutionB
```

> **图 4**：分流点只有一个——工作负载是否需要稳定尾延迟；需要则关闭同步规整，不需要则用 `madvise` 把大页收益限制在显式声明的区间。

### 5.1 低延迟数据库：关闭 THP 与后台合并

在系统引导阶段或运行时彻底关闭透明大页：

```bash
# 不变量：enabled=never 阻止新映射自动合并；已存在的大页不会被立即拆分
echo never > /sys/kernel/mm/transparent_hugepage/enabled
# 不变量：defrag=never 阻止缺页路径发起同步规整
echo never > /sys/kernel/mm/transparent_hugepage/defrag

# 持久化固化到系统引导参数 (推荐 /etc/default/grub)
# 在 GRUB_CMDLINE_LINUX 尾部追加:
transparent_hugepage=never
# 更新引导
update-grub
```

同时确认关闭后台大页扫描合并守护线程的规整行为：

```bash
# 不变量：关闭 khugepaged 的后台规整，避免它继续为大页搬迁页面
echo 0 > /sys/kernel/mm/transparent_hugepage/khugepaged/defrag
```

### 5.2 大模型推理与超算：`madvise` + `defer` 协同

若宿主机承载大模型推理服务（如 vLLM、SGLang），又不想承担全系统的 Direct Compaction 风险，可把配置设为 `madvise`：

```bash
# 不变量：enabled=madvise 仅对显式 MADV_HUGEPAGE 的区间启用大页
echo madvise > /sys/kernel/mm/transparent_hugepage/enabled
# 不变量：defer+madvise 将规整改为异步，不在缺页路径同步阻塞
echo defer+madvise > /sys/kernel/mm/transparent_hugepage/defrag
```

这套组合的分工是：

- **`enabled=madvise`**：系统默认使用安全的 4KB 小页，不为普通进程自动分配大页；
- **`defrag=defer+madvise`**：显式申请大页遇到碎片时，不执行同步 Direct Compaction，而是唤醒后台 `kcompactd` 异步整理；前端先用 4KB 页快速返回。

---

## §6 架构决策矩阵：4KB、静态 HugeTLB 与 THP 的边界

| 对比维度 | 标准 4KB 分页机制 | 静态大页 (HugeTLB) | 透明大页 (THP 默认配置) |
| :--- | :--- | :--- | :--- |
| **TLB 覆盖率与命中率**| 极低（大工作集频繁 TLB 缺失）| **高（减少大内存寻址的 TLB Miss）**| 理论高，实际受碎片化制约 |
| **内存分配确定性** | **确定（极少发生长周期挂起）**| **确定（启动预分配固定物理池）**| **差（突发 Direct Compaction 卡顿）** |
| **写时复制（CoW）影响**| 开销最小（仅复制 4KB 局部页）| 不支持（通常用于不可变共享内存） | **灾难性放大（512 倍物理写放大）** |
| **应用程序接入成本** | 0 成本（操作系统原生默认） | 较高（需显式申请并在 OS 预留）| 0 成本（由操作系统透明尝试） |
| **推荐适用场景** | **所有通用微服务、Web 网关、低延迟 RPC** | **超大规模分布式数据库核心内存池** | **严禁在生产开启默认 `always`** |

> **表 1**：三种分页策略的差异不在“是否用大页”，而在连续物理内存由谁预留、合并成本由谁承担。

---

## 总结与重点回溯

THP 是操作系统试图用通用自动化策略解决专用硬件瓶颈的典型反例。2MB 大页的收益真实存在，但收益属于 TLB 覆盖；代价则被 Direct Compaction 与 CoW 放大后，转移到了业务线程的缺页路径。

在部署高性能底层基础设施之前，先按下面的判据表确认边界，再决定是关闭 THP、改用 `madvise`，还是为特定内存池预留静态大页。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 大页收益来自单条 TLB 覆盖放大 | 工作集明显超过 TLB 覆盖时成立；局部性极强时收益有限 | §1 | 图 1 |
| Direct Compaction 由连续页不足触发 | 碎片化且 `defrag` 允许同步规整时成立 | §2 | 图 2 |
| 规整停顿转嫁给业务线程 | 分配发生在业务线程缺页路径；后台 `kcompactd` 不阻塞前端 | §2 | 图 2 |
| `fork` + CoW 放大复制粒度 | 依赖 `BGSAVE` / AOF 重写的写密集服务风险最高 | §3 | 图 3 |
| `compact_stall` 可用于归因 | 需按速率观察，累计值本身不能定位单次尖刺 | §4 | 代码 |
| `funclatency` 能量化长尾 | 需要符号与权限；示意输出不代表固定生产数值 | §4 | 代码 |
| 低延迟数据库应关闭 THP | 以稳定尾延迟优先于 TLB 收益 | §5 | 图 4 |
| `madvise` + `defer` 限定收益区间 | 应用需显式调用 `MADV_HUGEPAGE`；不适用于完全不改造的程序 | §5 | 图 4 |
| 策略选择取决于内存可规划性 | 静态大页适合长期稳定池；THP 适合通用负载 | §6 | 表 1 |

一句话收束：**先判断内存能否预先规划、进程是否依赖 CoW，再决定关闭 THP 还是限定其作用区间；把自动当成免费，尾延迟就会替你付账。**

## 参考资料

1. **Linux Kernel Documentation**: `Documentation/admin-guide/mm/transhuge.rst`.
2. **Andrea Arcangeli (Red Hat)**: *Transparent Hugepage Support (KVM Forum)*.
3. **Redis Official Administration Guide**: *Latency issues related to Transparent Huge Pages*.
4. **Mel Gorman**: *Understanding the Linux Virtual Memory Manager (Prentice Hall)*.

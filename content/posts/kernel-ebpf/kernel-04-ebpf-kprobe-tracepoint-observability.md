---
title: "eBPF 无侵入可观测性 Kprobe Tracepoint 与 Off-CPU 溯源"
description: "直击 Linux 系统级性能排障的最前线：从 Kprobe 动态探针的断点替换（int3）与寄存器捕获机理、Tracepoint 零损耗静态探针，到基于 eBPF 捕获 sched_switch 深度溯源 Off-CPU 阻塞时延的完整方法。"
publishedAt: "2026-08-30"
updatedAt: '2026-12-07'
tags: ["Linux内核", "eBPF", "Kprobe", "Tracepoint", "可观测性", "Off-CPU分析", "性能排障"]
draft: false
featured: true
series: "Linux 内核网络与 eBPF 性能工程"
---

**TL;DR：** 传统 APM 链路追踪依赖代码埋点（SDK）或 Java Agent 字节码重写，对性能有侵入，也看不到内核层的真实瓶颈。**基于 eBPF 的无侵入可观测性**打破用户态与内核态的边界：**Kprobe/Kretprobe** 通过动态写入 `0xCC`（`int3`）捕获寄存器上下文；**Tracepoint** 在内核编译期预埋静态探针，未激活时只是一条 NOP。更关键的是，CPU 火焰图只回答「CPU 在忙什么」（On-CPU），无法解释「CPU 很低但响应很慢」；挂载 **`sched_switch`** 探针，可以还原线程因锁、磁盘或网络等待被切出 CPU 的完整栈与阻塞区间。

## 前言

线上 P99 延迟飙升时，工程师最先看到的往往是 CPU 使用率不高、线程数正常、日志也没有报错。问题不在「谁在忙」，而在「谁在等」。

传统工具链恰好只擅长回答前者：`top` 看得到进程在不在跑，`perf` 火焰图看得到 On-CPU 热点，却看不到线程被切出 CPU 之后发生了什么。

eBPF 探针把观测点放进内核，让「等待」第一次变成可度量、可归因的数据。

> **核心命题卡**
> - **核心问题**：如何在不重启应用、不修改二进制的前提下，同时解释 CPU 忙碌热点与 Off-CPU 阻塞时延？
> - **核心判断**：Kprobe 换取覆盖面，Tracepoint 换取稳定性；真正的长尾归因必须把 `sched_switch` 的切出/切入时间差与调用栈关联起来，单看任一探针都不够。
> - **适用边界**：适用于可加载 eBPF 的现代内核与有符号信息的用户态程序；内核被裁剪、BTF 缺失或容器禁用 `CAP_BPF` 时能力会受限。
> - **跳读索引**：传统工具盲区 → §1；Kprobe 断点机理 → §2；Tracepoint 静态探针 → §3；Off-CPU 溯源与代码 → §4；探针选型 → §5。

---

## §1 火焰图只看得到 On-CPU，看不到线程为何被切出

排查延迟时，工程师常用的三件工具各有盲区：

| 工具 | 能回答的问题 | 盲区 |
| --- | --- | --- |
| `top` / `vmstat` | 机器整体 CPU、内存与上下文切换趋势 | 无法定位到具体函数或等待对象 |
| `pstack` / `gdb attach` | 当前线程的用户态调用栈 | 会暂停进程，可能放大线上超时 |
| `perf record -F 99` 火焰图 | CPU 正在执行哪些函数 | 只统计 On-CPU 样本，等待中的线程不出现 |

> **表 1**：三件传统工具分别覆盖宏观指标、瞬时栈与 On-CPU 热点，却共同遗漏了线程被切出 CPU 之后的等待区间。

这三件工具缺的是同一类数据：线程离开 CPU 之后，究竟在等锁、等 I/O，还是等网络。要补齐这段空白，需要能把探针放进内核的机制。

---

## §2 Kprobe 用断点替换把任意内核函数变成探针

Kprobe 允许开发者在几乎任何内核函数的任意指令位置动态挂载 eBPF 探针，而无需重新编译内核。

![Kprobe 动态插桩机理：断点指令替换与寄存器上下文捕获时序](../../../public/images/ebpf-kprobe-int3-breakpoint.svg)

> **图 1**：Kprobe 用 `int3` 替换原指令并捕获 `pt_regs`，执行完探针后再单步恢复原指令；灵活性来自断点，开销也来自断点。

### 一次 Kprobe 触发要经过四步

1. **注册与指令备份**：内核记录目标函数首地址的原指令字节，并保存至 `struct kprobe`。
2. **断点指令替换（`text_poke`）**：内核利用写保护覆盖机制，将目标函数首字节替换为 `0xCC`（x86 下的 `int3` 软件中断指令）。
3. **触发 CPU 异常与现场压栈**：CPU 执行到该函数时硬件触发 `#BP` 陷阱；内核把当前寄存器状态封装为 `struct pt_regs` 压栈，并作为入参传给绑定的 eBPF 程序。
4. **单步恢复（Single-step out-of-line）**：eBPF 逻辑执行完毕后，内核在专用指令插槽中执行被备份的原指令，恢复寄存器现场并跳过断点位置。

> **Kretprobe 补充：** 用于在函数返回时捕获返回值与耗时。它修改函数的返回地址指针，当函数执行 `ret` 时先跳入 eBPF 处理程序，记录结束时间戳后再跳回真正的调用者。

Kprobe 的代价与收益同源：它能指向任意符号，因此也绑定了内核内部函数名与签名；内核升级后符号消失或参数变更，探针就会失效。

---

## §3 Tracepoint 用编译期 NOP 换取跨版本稳定

Kprobe 灵活，但依赖断点异常和单步执行，单次触发开销在百纳秒量级；函数入参也可能随 Linux 内核小版本变化。

为了在长期生产监控中追求稳定与低损耗，内核开发者在核心关键路径上预置了 **Tracepoint（静态跟踪点）**。

### NOP 设计如何做到按需付费

- 内核源码通过 `TRACE_EVENT()` 宏在关键路径预埋探针，例如网络收包 `net:netif_receive_skb`、进程调度 `sched:sched_switch`、系统调用 `syscalls:sys_enter_openat`。
- **未激活时**：该位置只编译为一条汇编 `NOP` 或静态跳转指令，运行时开销可忽略。
- **激活时**：内核把 `NOP` 改写为直接函数跳转（Direct Call），单次触发开销在十纳秒量级。

```bash
# 查看当前内核支持的静态 Tracepoint；只读枚举，不改变任何探针状态
$ sudo perf list tracepoint | grep sched:
  sched:sched_switch          [Tracepoint event]
  sched:sched_wakeup          [Tracepoint event]
  sched:sched_process_fork    [Tracepoint event]
```

代价是覆盖面：Tracepoint 只能观测内核开发者预先埋点的位置，无法像 Kprobe 那样指向任意函数。生产上通常先用 Tracepoint 建立稳定基线，再用 Kprobe 补足缺口。

---

## §4 Off-CPU 溯源的关键是 sched_switch 的时间差

### Off-CPU 时延为什么是长尾的主要来源

![eBPF 进程 On-CPU 算力消耗 vs Off-CPU 锁等待阻塞全景可观测性模型](../../../public/images/kernel-ebpf-off-cpu-observability-timeline.svg)

> **图 2**：请求总延迟由 On-CPU 执行时间与 Off-CPU 等待时间相加而成；火焰图只覆盖前者，后者需要调度器事件才能还原。

一个请求的总延迟可以写成：

$$\text{Total Latency} = \text{Time}_{\text{On-CPU}} + \text{Time}_{\text{Off-CPU}}$$

在很多 P99 长尾场景里，时间主要消耗在 Off-CPU 阻塞挂起阶段，而不是计算本身。这也是「CPU 使用率不高但响应很慢」的常见解释。

### sched_switch 如何把等待区间变成栈数据

![eBPF 深度捕获 Off-CPU 阻塞时延与系统级瓶颈溯源](../../../public/images/ebpf-off-cpu-stack-trace.svg)

> **图 3**：在切出时记录起点与调用栈，在切入时计算时间差并按栈聚合，阻塞时长就变成了可排序的火焰图宽度。

通过挂载内核调度器 Tracepoint `sched_switch`，算法可以归结为四步：

1. **切出时刻（Switch Out）**：进程被切出 CPU 时，eBPF 记录时间戳 `t_start`，并抓取当前线程的用户态与内核态调用栈 ID，存入 BPF Hash Map。
2. **切入时刻（Switch In）**：进程重新被调度时，计算时间差 $\Delta t = t_{\text{now}} - t_{\text{start}}$。
3. **直方图累加**：把 $\Delta t$ 累加到对应 Stack ID 的桶中。
4. **生成 Off-CPU 火焰图**：导出并渲染后，火焰图宽度直接代表该调用栈导致进程阻塞的总时长。

#### Off-CPU 分析 eBPF C 语言核心源码 (`offcpu.bpf.c`)

```c
#include <vmlinux.h>
#include <bpf/bpf_helpers.h>
#include <bpf/bpf_tracing.h>
#include <bpf/bpf_core_read.h>

// 不变量 1：每个 PID 同一时刻最多只有一个未结算的切出起点
struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __type(key, u32);   // PID
    __type(value, u64); // t_start
    __uint(max_entries, 10240);
} start_time_map SEC(".maps");

// 调用栈 ID 到栈帧的映射由内核维护
struct {
    __uint(type, BPF_MAP_TYPE_STACK_TRACE);
    __uint(key_size, sizeof(u32));
    __uint(value_size, 128 * sizeof(u64));
    __uint(max_entries, 10000);
} stack_traces SEC(".maps");

// 不变量 2：阻塞时间只按 Stack ID 累加，不按单次事件覆盖
struct {
    __uint(type, BPF_MAP_TYPE_HASH);
    __type(key, u64);   // Stack ID
    __type(value, u64); // 累加阻塞总微秒数
    __uint(max_entries, 10240);
} offcpu_counts SEC(".maps");

SEC("tp_btf/sched_switch")
int BPF_PROG(on_sched_switch, bool preempt, struct task_struct *prev, struct task_struct *next) {
    u32 prev_pid = BPF_CORE_READ(prev, pid);
    u32 next_pid = BPF_CORE_READ(next, pid);
    u64 now = bpf_ktime_get_ns();

    // 不变量 3：切出时写入起点；PID 0 是 idle，跳过
    if (prev_pid != 0) {
        bpf_map_update_elem(&start_time_map, &prev_pid, &now, BPF_ANY);
    }

    // 不变量 4：切入时读取并删除起点，保证每次阻塞只结算一次
    u64 *start_ts = bpf_map_lookup_elem(&start_time_map, &next_pid);
    if (start_ts) {
        u64 delta_us = (now - *start_ts) / 1000; // 转为微秒
        bpf_map_delete_elem(&start_time_map, &next_pid);

        // 只关注超过 1ms 的显著等待，过滤噪声
        if (delta_us > 1000) {
            u64 stack_id = bpf_get_stackid(ctx, &stack_traces, BPF_F_USER_STACK);
            if ((s64)stack_id >= 0) {
                u64 *total_time = bpf_map_lookup_elem(&offcpu_counts, &stack_id);
                if (total_time) {
                    *total_time += delta_us;
                } else {
                    bpf_map_update_elem(&offcpu_counts, &stack_id, &delta_us, BPF_ANY);
                }
            }
        }
    }
    return 0;
}

char _license[] SEC("license") = "GPL";
```

这套算法的关键不变量是：切出时必须记录起点，切入时必须删除起点；漏删会让下一次阻塞被重复计时，起点覆盖则会让长等待被截短。

#### 用 bpftrace 一行命令捕获线上进程的 Off-CPU 阻塞调用栈

如果无需编写复杂 C 代码，在生产服务器上只需运行一段 `bpftrace` 脚本，即可实时输出耗时最长的阻塞调用栈直方图：

```bash
# 不变量：同一 PID 的起点先写入、后删除，避免跨次阻塞串账
$ sudo bpftrace -e '
tracepoint:sched:sched_switch /args->prev_pid == 12345/ {
    @start[args->prev_pid] = nsecs;
}
tracepoint:sched:sched_switch /@start[args->next_pid]/ {
    $duration_ms = (nsecs - @start[args->next_pid]) / 1000000;
    delete(@start[args->next_pid]);
    if ($duration_ms > 5) {
        @[ustack, comm] = sum($duration_ms);
    }
}'
```

---

## §5 探针选型由稳定性、开销与符号依赖共同决定

| 探针类型 | 插桩位置 | 性能损耗 | 稳定性与兼容性 | 最佳应用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **Kprobe / Kretprobe** | 任意内核函数入口 / 返回点 | 中（百纳秒量级，涉及断点异常） | 依赖内核特定函数名与签名 | 临时排查未预留静态点的隐蔽内核 Bug、TCP 内部状态追踪 |
| **Tracepoint** | 内核核心预埋静态宏 | **低（十纳秒量级，直接跳转）** | **高（内核 ABI 强保证，跨版本稳定）** | **生产长期指标监控**（调度延迟、网络收发包统计、I/O 追踪） |
| **USDT** | 用户态应用程序预埋探针 | 低（基于 DTrace 风格） | 依赖应用二进制预先编译 | JVM、PostgreSQL、MySQL、Node.js 用户态无侵入追踪 |
| **Uprobe** | 任意用户态二进制代码指令 | 较高（涉及用户-内核-用户两次切态） | 依赖 ELF 符号表 | 零侵入抓取 HTTPS 握手明文、Go 协程调度函数耗时分析 |

> **表 2**：四类探针在覆盖面、开销、稳定性与符号依赖上各让渡一项能力，选型应优先满足生产稳定性，再用动态探针补盲区。

掌握了从网卡到内核探针的全链路机制后，还需要掌控出口流量的调度与整形。下一篇进入 Linux 流量控制与拥塞调度：qdisc 排队规则、HTB 分层令牌桶与 BBR 联动调优。

---

## 总结与重点回溯

Kprobe 与 Tracepoint 不是互相替代的关系：前者用断点换覆盖面，适合定位未知问题；后者用编译期埋点换稳定性，适合长期监控。

真正让长尾可解释的，是把 On-CPU 热点与 Off-CPU 等待放在同一条时间轴上；`sched_switch` 的时间差与调用栈，正是连接两者的桥。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 火焰图只覆盖 On-CPU，长尾需另找数据 | 线程存在显著等待时成立；纯计算型瓶颈仍以 On-CPU 为主 | §1 | 表 1 |
| Kprobe 以断点替换获得任意符号覆盖 | 依赖内核函数名与签名，内核升级后可能失效 | §2 | 图 1 |
| Tracepoint 以 NOP 埋点获得跨版本稳定 | 只能观测预埋位置，覆盖面有限 | §3 | 代码、正文清单 |
| Off-CPU 归因依赖切出/切入时间差 | 必须成对记录与删除起点；漏删或覆盖都会失真 | §4 | 图 2、图 3 |
| 阻塞时长按 Stack ID 累加才能排序 | 需过滤短等待噪声，并保证栈采集成功 | §4 | 代码 |
| 探针选型先稳定后灵活 | 生产长期监控优先 Tracepoint，动态补盲用 Kprobe/Uprobe | §5 | 表 2 |

## 参考资料

- Linux 内核文档：Kprobes——内核动态探针的注册与限制，<https://docs.kernel.org/trace/kprobes.html>
- Linux 内核文档：Tracepoints——静态探针与 BPF 关联，<https://docs.kernel.org/trace/tracepoints.html>

---
title: "Linux 脏页回写与 balance_dirty_pages 卡顿分析"
description: "深度拆解高吞吐写入下系统 Load Average 飙升至上百、业务进程全线陷入 D 状态（不可中断睡眠）的深层物理机理。详析 dirty_background_ratio 与 dirty_ratio 的三区间状态机、bdi_writeback 刷盘线程、大内存服务器下的百分比陷阱，以及 dirty_bytes 调优与 cgroup v2 I/O 隔离的生产实践。"
publishedAt: "2026-09-19"
updatedAt: '2026-12-07'
tags: ["Linux内核", "PageCache", "I/O性能", "系统调优", "存储引擎", "稳定性工程"]
draft: false
featured: false
series: "Linux 内核网络与 eBPF 性能工程"
---

**TL;DR：** CPU 空闲而 Load 飙升、写入线程集体进入 `D` 状态，常见根因不是磁盘故障，而是 `balance_dirty_pages` 的硬限流。内核用 `dirty_background_ratio` 与 `dirty_ratio` 管理脏页；在 512GB 内存上，默认 20% 允许约 102.4GB 脏页，排空时间按磁盘写速放大。本文拆解三区间状态机，并给出 `dirty_bytes` 与 cgroup v2 的收敛边界。

## 前言

一次典型现场是：数据库从库正在导入大批量数据，CPU 利用率很低，`load average` 却持续攀升，MySQL 或 Kafka 的写入线程全部变成 `D` 状态，`kill -9` 也没有反应。

这不是磁盘“坏了”，而是 buffered write 把稳定性成本转嫁给了发起写入的进程。内核先让数据停留在 Page Cache，等脏页逼近硬限，再让写入者自己等待排空。

> **核心命题卡**
> - **核心问题**：为什么 CPU 与磁盘都不繁忙时，写入进程会被内核挂起数十秒甚至更久，Load 却持续飙高？
> - **核心判断**：`balance_dirty_pages` 把“内存写缓冲”的稳定性成本转嫁给写入进程；百分比阈值在超大内存上把绝对脏页预算放大到磁盘无法及时排空的量级。
> - **适用边界**：buffered write 路径；使用 `O_DIRECT`、已做 cgroup 限速或内存较小的机器上，结论会减弱甚至反转。
> - **跳读索引**：现场与调用链 → §1；三区间状态机 → §2；百分比算术 → §3；源码循环 → §4；生产收敛 → §5；实验边界 → §6。

---

## §1 CPU 空闲而 Load 飙高：写入进程到底睡在哪里

Buffered write 的第一段路径不碰磁盘。`write()` 把用户数据复制进 Page Cache，给页打上 `PG_dirty`，然后立刻返回；真正落盘由后台回写线程异步完成。

问题出在第二段：当脏页总量逼近内核设定的上限，写入路径会调用 `balance_dirty_pages_ratelimited()`，把进程按在 `balance_dirty_pages()` 里等待。

```text
# 不变量：buffered write 先写 Page Cache 并标脏，不等待落盘
write(fd, buf, len)
  → sys_write()
  → vfs_write() → generic_file_buffered_write()
  → 数据拷贝进 Page Cache，页标记 PG_dirty
  → balance_dirty_pages_ratelimited()
  → 脏页超过硬限
  → balance_dirty_pages() → io_schedule()
  → 进程进入 TASK_UNINTERRUPTIBLE（D 状态）
# 代价：写调用延迟由脏页排空速度决定，而不是由 memcpy 决定
```

`D` 状态是不可中断睡眠。信号可以挂起，但进程不会在系统调用返回前响应，所以 `kill -9` 看起来“没有反应”。Linux 的 Load Average 又把 `D` 状态任务计入运行队列，于是出现 CPU 空闲、Load 高企的错位。

### 1.1 为什么监控看到的 CPU 与 Load 会背离

Load Average 统计的是可运行任务与不可中断任务，不是 CPU 占用率。写入线程在 `io_schedule()` 中等待时，既不消耗 CPU，也不会从负载计数中消失。

这就是排障时最容易误判的一步：看到 Load 高就加 CPU，或看到 `wa` 高就换盘，都可能绕开真正的限流点。先确认 `D` 状态进程的调用栈，比先换硬件更有效。

---

## §2 两道路水位如何把写入者从生产者变成刷盘工

Linux 用两道路水位把脏页分成三个区间。它们不是三个独立开关，而是同一条反馈回路上的三个采样点。

```mermaid
flowchart LR
    %% 不变量：脏页比例只决定进入哪个区间，排空速度仍由底层设备决定
    subgraph Zone1["第一区间：安全区（0 ~ dirty_background_ratio）"]
        Z1["脏页低于 10%<br/>写入只落 Page Cache，调用快速返回 (FAST_ASYNC)"]
    end

    subgraph Zone2["第二区间：警戒区（dirty_background_ratio ~ dirty_ratio）"]
        Z2["10% ~ 20%<br/>唤醒 kworker/bdi_writeback 异步刷盘<br/>应用放行，但开始软限流延时"]
    end

    subgraph Zone3["第三区间：硬限区（> dirty_ratio）"]
        Z3["脏页 >= 20%<br/>触发 balance_dirty_pages 同步拦截<br/>应用在内核态挂起等待排空 (D 状态)"]
    end

    Zone1 -->|"写入持续快于回写"| Zone2
    Zone2 -->|"突发流量击穿硬限"| Zone3
```

> **图 1**：脏页比例从安全区升到硬限区时，内核的处理方式从“只写缓存”依次切换为“后台回写”和“阻塞写入者”。

### 2.1 四个 sysctl 参数各自承诺什么

| 参数 | 默认值 | 作用 | 误配后果 |
| --- | --- | --- | --- |
| `vm.dirty_background_ratio` | 10% | 超过即唤醒后台 `bdi_writeback` 异步回写 | 设得过高，脏页在高位停留更久 |
| `vm.dirty_ratio` | 20% | 超过即让写入进程同步停等 | 大内存上绝对预算过大，排空时间被放大 |
| `vm.dirty_expire_centisecs` | 3000（30 秒） | 脏页最长容忍寿命 | 设得过长，断电时丢失窗口更大 |
| `vm.dirty_writeback_centisecs` | 500（5 秒） | 后台扫描周期 | 设得过长，超期脏页回收更慢 |

> **表 1**：四个参数分别控制“何时开始回写、何时阻塞写入、脏页能活多久、后台多久扫一次”，不能只看其中一个。

### 2.2 软限流为什么仍然放行写入

脏页超过 `dirty_background_ratio` 后，内核唤醒后台回写线程，但写入路径通常继续放行。这个区间的目标是削峰，不是停写。

如果后台回写能跟上产生速度，脏页会在两个水位之间来回摆动，业务只看到轻微延迟。真正危险的是产生速度持续高于设备排空速度，把脏页推向硬限。

### 2.3 硬限为何把写入者变成刷盘工

越过 `dirty_ratio` 后，`balance_dirty_pages()` 会让写入进程睡眠，并可能主动触发回写。此时写入者不再只是生产者，还要承担一部分清理工作。

这个设计把内存压力直接反馈给最了解写入节奏的进程，避免 OOM Killer 无差别终止。代价是延迟不可预测：进程睡多久，取决于脏页超标多少，以及设备排空多快。

---

## §3 大内存上的百分比陷阱：把 20% 换算成绝对时间

早期服务器内存只有几百 MB 到几 GB，20% 的硬限意味着几百 MB 脏页，磁盘通常在一两秒量级内排空。今天 512GB 甚至 1TB 的机器沿用同一默认值，绝对预算被放大了三个数量级。

### 3.1 512GB 下的脏页预算与排空时间

脏页预算与排空时间可以写成两个简单关系：

$$\text{DirtyBudget} = \text{RAM} \times \text{dirty\_ratio}$$

$$\text{DrainTime} = \frac{\text{DirtyBudget}}{\text{DeviceWriteThroughput}}$$

以 512GB 内存、默认 20% 计算，硬限对应约 102.4GB 脏页。下表按三种持续写速估算排空时间；这些是模型值，不是实测基准。

| 存储介质 | 持续写速（假设） | 默认硬限脏页量 | 模型估算排空时间 |
| --- | --- | --- | --- |
| HDD / 普通云盘 | 150 MB/s | 102.4 GB | 约 699 秒 |
| 企业级 SATA SSD | 500 MB/s | 102.4 GB | 约 210 秒 |
| 企业级 NVMe SSD | 2500 MB/s | 102.4 GB | 约 42 秒 |

> **表 2**：排空时间与设备持续写速成反比；表值是“脏页预算 ÷ 写速”的算术结果，真实设备在混合负载下通常更慢。

这张表只回答量级问题。真实设备会受到写放大、垃圾回收、RAID 写惩罚与并发读的影响，实际排空时间可能更长；但只要估算已经达到几十秒，就足以击穿大多数在线服务的超时预算。

### 3.2 为什么秒级停顿会被放大成集群雪崩

Raft、etcd 与 Kubernetes 的健康检查通常按秒级超时设计。节点停止响应超过阈值，就会被判定为失联，触发选主或副本重平衡。

重平衡会带来新的跨节点写入与网络流量，进一步推高其他节点的脏页。一个节点的排空停顿，可能沿着成员变更与流量迁移扩散成集群级故障。

---

## §4 balance_dirty_pages 为何必须用不可中断睡眠

`mm/page-writeback.c` 中的真实实现包含 per-task ratelimit、IO 成本反馈与 cgroup 限额，远比下面这段伪代码复杂。这里只保留与“为什么进程会睡”直接相关的骨架。

### 4.1 循环只在脏页回落后放行

```c
/* 伪代码节选：省略 per-task ratelimit、cgroup 与 IO 成本反馈 */
static void balance_dirty_pages(struct bdi_writeback *wb,
                                unsigned long pages_dirtied)
{
    for (;;) {
        // 不变量：每轮都重新采样全局与 cgroup 的脏页统计
        domain_dirty_limits(&dtc);

        // 不变量：只有脏页回落到阈值以下，才允许写入者离开循环
        if (dtc.dirty <= dtc.thresh)
            break;

        // 不变量：pause 随超标量增长，不是固定惩罚
        pause = HZ * (dtc.dirty - dtc.thresh) / ratelimit_pages;

        // 不变量：必须使用不可中断睡眠，避免信号打断元数据事务
        __set_current_state(TASK_UNINTERRUPTIBLE);
        io_schedule_timeout(pause);

        // 不变量：写入者同时充当回写推动者
        wb_start_background_writeback(wb);
    }
}
```

`pause` 的表达式说明限流不是“超过阈值就固定睡多久”，而是随超标量放大。脏页越多、超过阈值越远，单次睡眠越长；这给了系统一个负反馈，但也让延迟分布出现长尾。

### 4.2 不可中断睡眠的副作用

`TASK_UNINTERRUPTIBLE` 保护的是文件系统元数据与内存分配器的完整性。如果在脏页极限边缘允许信号强行打断，未完成的内存事务可能留下不一致状态。

副作用落在可观测性上：进程仍在负载统计中，却不响应信号，也不消耗 CPU。监控如果只看 CPU 使用率，就会把这类故障误判为“系统空闲”。

---

## §5 三种收敛手段分别约束预算、缓存归属与租户吞吐

三套手段解决的是不同层面的问题：`dirty_bytes` 限制全局脏页预算，`O_DIRECT` 让应用自己管理缓存，cgroup v2 把噪声邻居隔离开。它们可以组合，但不能互相替代。

### 5.1 用 dirty_bytes 取代百分比

在超大内存机器上，百分比阈值把预算交给内存容量，而不是设备排空能力。更稳妥的做法是按“可接受的最坏排空时间”反推绝对字节数。

设置 `vm.dirty_bytes` 与 `vm.dirty_background_bytes` 后，对应的 ratio 参数会被内核置为 0，两组参数互斥。下面的 512MB 是示例基线，不是通用常数：

```ini
# /etc/sysctl.d/99-dirty-cache.conf
# 不变量：设置 *_bytes 后对应 ratio 自动归零，二者互斥
# 不变量：阈值应按“设备写速 × 可接受停顿”反推，不是照抄常数

# 脏页达到 256MB 时唤醒后台回写
vm.dirty_background_bytes = 268435456

# 全局脏页硬上限 512MB
vm.dirty_bytes = 536870912

# 脏页最长容忍 10 秒
vm.dirty_expire_centisecs = 1000

# 每 1 秒扫描一次
vm.dirty_writeback_centisecs = 100
```

同样的 512MB 预算，在不同设备上的模型排空时间差异很大：

| 脏页硬限 | NVMe 2500 MB/s | SATA SSD 500 MB/s | HDD 150 MB/s |
| --- | --- | --- | --- |
| 512 MB | 约 0.2 秒 | 约 1.0 秒 | 约 3.4 秒 |

> **表 3**：把硬限从“内存的 20%”改为绝对字节后，最坏排空时间不再随内存容量膨胀，而是由设备写速决定。

### 5.2 对自研引擎使用 O_DIRECT 的边界

`O_DIRECT` 绕过 Page Cache，让应用自己管理 Buffer Pool 与刷盘节奏。MySQL InnoDB、RocksDB 等引擎可以配置为使用这条路径，以便把缓存策略与持久化语义握在自己手里。

它不是通用加速开关。`O_DIRECT` 要求缓冲区与偏移对齐，绕过预读与写合并，随机小 I/O 可能更慢。只有应用已经具备成熟的缓存与调度逻辑时，绕过内核才划算。

### 5.3 用 cgroup v2 io.max 隔离噪声邻居

一台 512GB 宿主机可能混部十几个 Pod。某个批处理 Pod 持续狂写，会占用全局脏页预算，让同一台机器上的在线服务一起排队。

cgroup v2 的块设备控制器可以按设备限制带宽与 IOPS：

```bash
# 不变量：io.max 按块设备主次设备号限速，不改变全局 dirty 阈值
# 不变量：限速值应低于设备可持续写速，给其他租户留出排空余量
echo "259:0 rbps=max wbps=52428800 riops=max wiops=5000" \
  > /sys/fs/cgroup/system.slice/batch-job.service/io.max
```

`io.max` 限制的是设备侧吞吐，不是脏页产生量；它让单个租户无法吃满设备，但全局 `dirty_bytes` 仍需单独配置。两层一起用，才能同时约束“产生多少”与“写多快”。

---

## §6 本地模型实验证明了什么，又漏掉了什么

`experiments/linux-dirty-writeback/sim.py` 用确定性算术复现了 512GB 内存下的水位、排空时间与三区间分类。它验证的是模型自洽性，不是生产磁盘基准。

```bash
# 不变量：脚本只做算术与状态分类，不产生真实写入，也不测量设备
python3 experiments/linux-dirty-writeback/sim.py
```

以下为脚本输出摘要；以 `#` 开头的行是本文附加的不变量标注，不属于脚本原始输出。

```text
# 不变量：默认 10% / 20% 在 512GB 上分别对应 51.2GB / 102.4GB
PASS 512GB 机器下默认异步回写线为 51.2GB | 51.2 GB
PASS 512GB 机器下默认同步阻塞线高达 102.4GB | 102.4 GB
# 不变量：排空时间 = 脏页预算 ÷ 持续写速，量级足以击穿秒级健康检查
PASS HDD 下回写排空耗时超 600 秒 (全盘假死) | 699.1 s
PASS SATA SSD 下回写排空耗时超 200 秒 (服务必然超时死锁) | 209.7 s
PASS 即便是 NVMe SSD，排空也需要长达 40 秒的全局卡顿 | 41.9 s
# 不变量：改用绝对字节上限后，停顿不再随内存容量增长
PASS 采用 dirty_bytes=512MB 后，NVMe 卡顿压缩至 0.2 秒级 | 0.205 s
PASS 采用 dirty_bytes=512MB 后，SATA SSD 卡顿压缩至 1 秒级 | 1.024 s
# 不变量：三区间由脏页量相对两道水位的位置决定
PASS 轻载时走 FAST_ASYNC
PASS 突破 10% 唤醒后台异步刷盘
PASS 突破 20% 业务进程陷入 D 状态
============================================================
ALL CHECKS PASSED: True (Total checks: 8)
============================================================
```

### 6.1 实验支持的结论

- 百分比阈值在超大内存上会放大绝对脏页预算；
- 排空时间与设备持续写速成反比，量级足以击穿秒级健康检查；
- 改用绝对字节上限后，最坏停顿不再随内存容量增长。

### 6.2 实验不支持的结论

- 不证明真实设备的持续写速，也不证明混合读写下的写放大；
- 不证明极小 `dirty_bytes` 不会损害顺序写吞吐；
- 不证明所有文件系统与内核版本都采用完全相同的限流公式。

把 `dirty_bytes` 设得过小，会让回写线程频繁启动，牺牲写合并收益。阈值应按设备与业务延迟目标反推，而不是追求越小越好。

---

## 总结与重点回溯

脏页卡顿的根因不是磁盘“慢”，而是内核把内存缓冲的稳定性成本推迟到硬限，再由写入进程一次性支付。百分比参数在内存容量较小时是合理近似，在 512GB 级机器上则把预算放大到设备无法及时排空的量级。

排查时先确认 `D` 状态进程的调用栈，再把内存比例换算成 GB 与秒；调优时优先用绝对字节约束全局预算，再用 `O_DIRECT` 与 cgroup v2 处理应用与租户边界。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| CPU 空闲而 Load 高，先查 `D` 状态调用栈 | Load 会计入不可中断任务；CPU 使用率不反映等待 | §1.1、§4.2 | 图 1、调用链代码块 |
| 百分比阈值在大内存上放大绝对预算 | 内存越大越明显；小内存机器差异有限 | §3.1 | 表 2、`sim.py` |
| 硬限触发后写入者承担排空成本 | buffered write 路径；`O_DIRECT` 绕开该路径 | §2.3、§4.1 | 图 1、源码节选 |
| 排空时间由脏页预算 ÷ 设备写速决定 | 假设设备持续写速稳定；混合负载下更慢 | §3.1 | 表 2、表 3 |
| 用 `dirty_bytes` 按停顿目标反推阈值 | 设置 bytes 后 ratio 归零；过小会损害写合并 | §5.1 | 表 3、ini 配置块 |
| `O_DIRECT` 只适合自管缓存的应用 | 需对齐；绕过预读与写合并，随机小 I/O 可能更慢 | §5.2 | 正文边界说明 |
| cgroup v2 `io.max` 约束租户设备吞吐 | 不改变全局脏页阈值，需与 `dirty_bytes` 配合 | §5.3 | bash 配置块 |
| 模型实验只验证量级，不代表真实设备 | 脚本为算术模型，不含写放大与混合 I/O | §6 | 输出摘要、`sim.py` |

## 参考资料

1. **Linux Kernel Source Code（`mm/page-writeback.c`）** - `balance_dirty_pages`、`balance_dirty_pages_ratelimited` 与刷盘水线计算实现。
2. **Kernel Documentation：`Documentation/admin-guide/sysctl/vm.rst`** - 详细阐述各 dirty 参数的物理语义与交互规则。
3. **LWN.net：Better active disk writeback throttling（2016）** - 深入探讨了内核在避免长时间 I/O 阻塞方面的演进历史。
4. **Brendan Gregg：Systems Performance: Enterprise and the Cloud (2nd Edition)** - 详解磁盘 I/O 饱和度与 `io_schedule` 延迟分析。

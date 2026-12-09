---
title: "Pulsar 存算分离架构与 BookKeeper Ledger 如何终结 Kafka 分区重平衡风暴"
description: "现代高并发消息引擎内核第 3 篇：拆解 Apache Pulsar 存算分离架构。先分析 Kafka 分区与 Broker 本地磁盘绑定后，扩容与故障迁移为何必须搬迁历史数据并诱发消费组重平衡；再解构 Pulsar 无状态 Broker 与 Apache BookKeeper 的两层解耦、不可变 Ledger/Fragment 分段模型，以及 Journal 与 EntryLog 的物理读写隔离；最后用 C++20 仿真对比两条扩容路径的网络与停机开销。"
publishedAt: "2026-11-13"
updatedAt: '2026-12-07'
tags: ["消息队列", "Pulsar", "Kafka", "BookKeeper", "存算分离", "重平衡", "系统架构"]
series: "现代高并发消息引擎内核：从磁盘顺序写到分布式事务消息"
category: "分布式系统与高可用架构"
draft: false
featured: true
---

# Pulsar 存算分离架构与 BookKeeper Ledger 如何终结 Kafka 分区重平衡风暴

**TL;DR：** Kafka 的分区数据目录直接落在 Broker 本地磁盘，稳定运行时路径最短；但扩容、缩容或磁盘故障时，分区必须连同历史数据一起跨网络搬迁。

搬迁期间磁盘与网络争用会放大心跳超时，进而让消费组反复重平衡。Pulsar 把计算与存储拆开：无状态 Broker 只做协议接入与分发，BookKeeper 用不可变 Ledger 分段持久化；新增节点只接管新分段的写入所有权，历史字节留在原 Bookie。

## 前言

Kafka 的存算一体不是设计失误。顺序写、PageCache 预读与 sendfile 零拷贝都依赖“数据就在本机磁盘”，这条路径在稳定运行时很难被击败。问题出在弹性动作上：一旦分区需要换一个 Broker 承载，历史数据就得跟着走。

Pulsar 的存算分离改的是这个动作的粒度。它不承诺单机吞吐一定更高，而是让扩容不再等于数据搬迁。本文沿着这条因果链，拆解 Ledger 分段、BookKeeper 双盘隔离，以及这次解耦新欠下的运维复杂度。

> **核心命题卡**
> - **核心问题**：当分区与物理 Broker 绑死时，弹性扩缩容为何必然退化为历史数据搬迁；存算分离又如何把扩容压缩成元数据所有权切换？
> - **核心判断**：Pulsar 的弹性优势不来自“网络更快”，而来自不可变 Ledger 分段——已有历史留在原 Bookie，新分段才纳入新节点，因此无需搬移历史字节；代价转移到 BookKeeper、元数据层与跨网络写路径的运维复杂度。
> - **适用边界**：适合主题/分区数量大、扩容频繁、冷热读混合的云原生消息场景；集群规模稳定且追求极简单机吞吐时，Kafka 的存算一体仍是更低成本的选择。
> - **跳读索引**：存算一体代价 → §1；两层解耦与 Ledger 分段 → §2；Journal/EntryLog 隔离 → §3；扩容仿真 → §4；选型边界 → §5；总结反查 → §末。

---

## §1 Kafka 存算一体的代价不在吞吐，而在扩容必须搬移分区数据

在 Kafka 的经典模型里，Broker 同时承担协议解析、连接管理与分区数据存储。每个分区对应本地日志目录，副本也落在固定 Broker 上。

```mermaid
flowchart LR
    subgraph KafkaCoupled["Kafka 存算一体模型：扩容必须搬移海量磁盘数据"]
        direction TB
        Broker1["Broker 1 (计算 + 存储)\n持有 Partition 0 (500GB 物理数据)"]
        Broker2["Broker 2 (计算 + 存储)\n持有 Partition 1 (500GB 物理数据)"]
        NewBroker["新加入的 Broker 3\n(空机需要分担负载)"]

        Broker1 & Broker2 -- "跨网络拷贝分区历史数据 (网络饱和 / 磁盘 I/O 爆满)" --> NewBroker
        NewBroker --> Storm["引发心跳超时 -> 消费者组反复全量 Rebalance 停机"]
    end

    subgraph PulsarDisaggregated["Pulsar 存算分离模型：只切换元数据，0 字节历史搬移"]
        direction TB
        subgraph ComputeLayer["计算层: 无状态 Broker 集群 (水平弹性扩缩)"]
            PBroker1["Pulsar Broker 1"]
            PBroker2["Pulsar Broker 2"]
            PBroker3["Pulsar Broker 3 (新加入)"]
        end

        subgraph StorageLayer["存储层: Apache BookKeeper (分布式 Ledger 存储池)"]
            Bookie1["Bookie 1"]
            Bookie2["Bookie 2"]
            Bookie3["Bookie 3"]
        end

        ComputeLayer -- "仅做元数据所有权切换 (ZooKeeper/etcd), 0 数据拷贝" --> StorageLayer
    end
```

> **图 1**：两条路径的差异不在单机数据路径，而在扩容动作——Kafka 搬迁分区历史，Pulsar 只切换新分段的写入所有权。

图 1 左侧的搬迁不是后台小任务。分区迁移会同时占用源 Broker 的磁盘读带宽、目标 Broker 的写带宽与跨机架网络，三者任一饱和，都会把正常读写请求挤到超时。

### §1.1 重平衡风暴是一条资源争用引发的级联链路

消费组重平衡通常不是 Rebalance 协议本身太慢，而是前置的资源争用把心跳与拉取请求拖过了超时阈值：

1. **磁盘 I/O 争用**：迁移任务占满源 Broker 读带宽，正常拉取开始排队。
2. **心跳超时**：消费者心跳因网络或 I/O 阻塞丢包，Coordinator 判定成员离线。
3. **全局暂停**：Coordinator 触发 Rebalance，暂停组内所有消费者的拉取。
4. **循环放大**：积压请求在重平衡后集中到达，瞬时超时再次触发下一轮。

这条链路的关键在于正反馈：搬迁越久，积压越多；积压越多，重平衡越频繁；每次重平衡又让搬迁期间无法正常消费。问题不会停在“慢”，而会滑向“持续不可用”。

---

## §2 Pulsar 把计算与存储拆成两层，Topic 退化为不可变 Ledger 链

Pulsar 的核心动作是把“消息存在哪里”从 Broker 进程里拿出去。Broker 变成无状态路由层，持久化由 BookKeeper 的 Bookie 集群承担；元数据由 ZooKeeper 或 etcd 统一保存。

```mermaid
flowchart LR
    subgraph TopicLedgers["Topic 分段模型: 一个 Topic 由多个不可变 Ledger 串联"]
        direction TB
        L1["Ledger 1 (历史已封口)"]
        L2["Ledger 2 (历史已封口)"]
        L3["Ledger 3 (当前正在追加写入的活动分段)"]
        L1 --> L2 --> L3
    end

    subgraph StorageBookies["BookKeeper 集群物理存储分布 (条带化分散)"]
        direction TB
        B1["Bookie 1 (存储 Ledger 1 的副本 A + Ledger 3 的副本 A)"]
        B2["Bookie 2 (存储 Ledger 1 的副本 B + Ledger 2 的副本 A)"]
        B3["Bookie 3 (存储 Ledger 2 的副本 B + Ledger 3 的副本 B)"]
    end

    TopicLedgers -. "条带化均匀分散在全部 Bookie 上" .-> StorageBookies
```

> **图 2**：Topic 在逻辑上是一条 Ledger 链，在物理上被条带化到多台 Bookie；扩容只影响下一次新建的 Ledger。

这条分层让扩容与数据位置解耦。Broker 不持有分区文件，因此增减计算节点不触发数据搬迁；Bookie 增减只影响后续 Ledger 的放置策略，已有 Ledger 的副本位置保持不变。

### §2.1 分段不可变：Ledger 与 Fragment 才是扩容的粒度

- Topic（或其分区）不是单个无限追加文件，而是由多个固定大小或固定时长的 Ledger 串联而成。
- Ledger 写满后立即封口（Sealed），进入不可变状态；后续写入开启新 Ledger。
- 在 Bookie 视角，一个 Ledger 又被切成多个 Fragment（片段），每个 Fragment 绑定一组 Ensemble 副本；追加写入按 Fragment 粒度选择副本集。
- 新 Bookie 加入后，已有 Ledger 原地不动；下一次创建 Ledger 时，放置算法才把新节点纳入候选集。
- 因而扩容的动作是“登记新节点 + 切换新分段写入权”，不是“搬移历史字节”。

代价也随之出现：读一条跨 Ledger 的历史消息，需要先查元数据定位分段，再向对应 Bookie 发起读请求；写路径则多了一次跨网络复制与仲裁。

---

## §3 Journal 与 EntryLog 的双盘分工，把冷读 I/O 挡在写入路径之外

Kafka 的冷读会污染 PageCache：离线任务回溯三天前的历史日志时，内核缓存被冷数据挤占，实时写入的页缓存命中率下降，写入延迟随之抬升。BookKeeper 用两块物理盘把这两类 I/O 分开。

```mermaid
flowchart LR
    subgraph BookKeeperWritePath["写入通道 (Write Path: 追求极速单调落盘)"]
        direction TB
        WriteReq["客户端写入消息"] --> FastJournal["写入专用高速 SSD: Journal 磁盘\n(严格顺序追加 + fsync)"]
        FastJournal -- "写入成功立即向客户端返回 ACK" --> MemBuffer["写入内存缓冲 Write Cache"]
    end

    subgraph BookKeeperReadPath["读取与异步落盘通道 (Read Path: 物理隔离)"]
        direction TB
        MemBuffer -- "后台批量刷盘 (Flush)" --> EntryLogDisk["独立普通磁盘: EntryLog + 索引文件"]
        ColdConsumer["离线冷数据消费者拉取历史消息"] --> EntryLogDisk

        Note["关键隔离: 冷数据读取产生的磁盘 I/O 争用，\n不会触碰独立的 Journal 物理盘"]
    end
```

> **图 3**：写入只等 Journal 顺序落盘并 fsync，EntryLog 由后台批量刷入；冷读只触碰 EntryLog 盘，不进入写入的持久化关键路径。

1. **Journal 盘**：专用 SSD，只做顺序追加与 fsync，是写入确认前的唯一同步点；容量小、写入模式单一。
2. **EntryLog 盘**：容量优先，接收内存聚合后的大块刷盘，并承载历史读取；冷读再重也落在独立设备上。
3. **隔离的边界**：隔离的是物理设备与 I/O 队列，不是绝对隔离——若两块盘共用控制器或云盘配额，争用仍可能穿透。

这也解释了为什么 BookKeeper 的写确认延迟主要取决于 Journal 的 fsync 能力，而不是 EntryLog 的批量刷盘速度。把 Journal 放在独立、低抖动的设备上，比单纯堆容量更重要。

---

## §4 用 C++20 对比两条扩容路径：数据搬迁与元数据切换

下面的仿真只做两件事：按给定分区大小与网络带宽估算 Kafka 式迁移的传输时间，以及按元数据 CAS 的固定开销估算 Pulsar 式扩容的切换时间。它不模拟真实磁盘抖动、副本同步与控制器排队，因此输出应读作“量级对比”，不是生产压测。

```cpp
// 不变量：本仿真只比较两条扩容路径的数量级，不模拟真实网络与磁盘抖动
#include <iostream>
#include <vector>
#include <chrono>
#include <string>
#include <iomanip>
#include <cstdint>
#include <memory>
#include <thread>

class StorageArchitectureBenchmark {
public:
    // 1. 模拟 Kafka 存算一体架构扩容：必须物理迁移分区历史数据
    void simulate_kafka_rebalance(size_t partition_size_gb, double network_bandwidth_gbps) {
        std::cout << "[Kafka 存算一体扩容模拟]:\n";
        std::cout << "  待迁移分区历史数据体积: " << partition_size_gb << " GB\n";

        auto start = std::chrono::high_resolution_clock::now();

        // 不变量：迁移时间 = 数据体积 / 可用带宽，与分区数量无关
        double bytes_transferred = partition_size_gb * 1024.0 * 1024.0 * 1024.0;
        double speed_bytes_per_sec = (network_bandwidth_gbps * 1e9) / 8.0;
        double migration_time_sec = bytes_transferred / speed_bytes_per_sec;

        std::cout << "  跨节点网络数据搬移消耗时间: " << std::fixed << std::setprecision(1)
                  << migration_time_sec << " 秒 (" << (migration_time_sec / 60.0) << " 分钟)\n";
        std::cout << "  产生的额外跨机架网络流量: " << partition_size_gb << " GB\n";
        std::cout << "  -> 风险: 期间磁盘 I/O 饱和，可能引发消费组心跳超时与重平衡\n\n";
    }

    // 2. 模拟 Apache Pulsar 存算分离架构扩容：无数据迁移，仅切换 Ledger 元数据
    void simulate_pulsar_expansion() {
        std::cout << "[Apache Pulsar 存算分离扩容模拟]:\n";
        auto start = std::chrono::high_resolution_clock::now();

        // 不变量：扩容只改元数据，耗时不随历史数据体积增长
        // 步骤 1: 封口当前活动 Ledger (在元数据中标记 Closed)
        // 步骤 2: 将新加入的 Bookie 注册进候选存储池
        // 步骤 3: 为当前 Topic 创建全新的 Ledger (写入元数据中心，如 etcd/ZooKeeper)
        std::this_thread::sleep_for(std::chrono::milliseconds(5)); // 5ms 仅为占位参数，不代表生产实测值

        auto end = std::chrono::high_resolution_clock::now();
        double elapsed_ms = std::chrono::duration<double, std::milli>(end - start).count();

        std::cout << "  完成新节点准入并分配新 Ledger 耗时: " << elapsed_ms << " 毫秒 (占位仿真值)\n";
        std::cout << "  产生的跨节点历史数据搬移流量: 0 字节 (Zero Data Migration)\n";
        std::cout << "  -> 架构评估: 扩容期间消费者无需感知历史数据搬迁\n\n";
    }
};

int main() {
    std::cout << "==========================================================\n";
    std::cout << "   Kafka 存算一体扩容 vs Pulsar 存算分离扩容对比仿真\n";
    std::cout << "==========================================================\n\n";

    StorageArchitectureBenchmark bench;

    // 不变量：两条路径使用同一分区规模与网络参数，差异只来自是否搬移历史数据
    bench.simulate_kafka_rebalance(500, 10.0);
    bench.simulate_pulsar_expansion();

    std::cout << "==========================================================\n";
    std::cout << "[核心结论]: 存算分离把弹性扩容的成本从数据搬迁转移到元数据切换\n";
    return 0;
}
```

仿真把差异压缩成一个比值：迁移时间与分区体积成正比，扩容切换时间与分区体积无关。这正是存算分离改变弹性上限的数学来源。

---

## §5 选型的真正变量不是弹性，而是你能承担多少运维复杂度

存算分离不是无条件更优。它把 Kafka 的单进程复杂度拆成 Broker、BookKeeper 与元数据层三套组件，故障域、升级顺序与容量规划都随之变多。

| 架构维度 | Apache Kafka (KRaft 模式) | Apache Pulsar (BookKeeper 存算分离) |
| :--- | :--- | :--- |
| **系统组件复杂度** | 较低：单进程单集群，KRaft 已去掉 ZooKeeper | 较高：需同时运维 Broker、BookKeeper 与元数据层 |
| **单机极值吞吐** | 较高：依赖本地 PageCache 与 sendfile 压榨单机总线 | 略低：跨网络调用 BookKeeper，写路径多一跳 |
| **弹性扩缩容** | 较慢：分区迁移涉及历史数据搬迁 | 较快：计算与存储独立扩容，不搬移历史数据 |
| **超多主题（Million Topics）** | 较弱：大量分区带来句柄与随机寻道压力 | 较强：轻量 Ledger 抽象，官方定位支持百万级 Topic |
| **冷热读写隔离** | 较弱：历史冷读污染 PageCache，拖累实时写入 | 较强：Journal 与 EntryLog 物理磁盘隔离 |

> **表 1**：两条路线并非简单的“新胜旧”，而是把成本放在不同层：Kafka 用本地数据路径换运维简单，Pulsar 用组件复杂度换弹性。

做选型时只需盯紧三条边界：

1. **主题/分区数量大、扩容频繁、冷热读混合 → 优先评估 Pulsar**：Ledger 分段与双盘隔离直接对应这些痛点。
2. **集群规模稳定、团队只熟悉 Kafka 运维、追求极简单机吞吐 → 保留 Kafka**：KRaft 已去掉 ZooKeeper，组件数更少。
3. **无法承担 BookKeeper 与元数据层的运维投入 → 不要为“弹性”引入存算分离**：弹性收益会被运维债抵消。

还有一个常被忽略的边界：存算分离降低的是“扩容搬数据”的成本，不降低“跨机房复制”和“副本同步”的成本。多副本一致性仍然要跨网络完成，这部分开销与架构是否分离无关。

---

## 总结与重点回溯

Kafka 与 Pulsar 的分歧，不是“旧架构 vs 新架构”，而是把弹性成本放在哪一层。Kafka 用本地磁盘换最短数据路径，扩容时支付搬迁成本；Pulsar 用跨网络写路径换元数据级扩容，平时支付组件与运维成本。

判断是否需要存算分离，只需问三个问题：扩容频率是否高到无法接受数据搬迁？主题数量是否大到单机元数据成为瓶颈？团队是否能长期维护 BookKeeper 与元数据层？三问有一问答否，Kafka 的简单性通常更划算。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 分区与 Broker 绑定使扩容退化为数据搬迁 | 仅当分区需要换节点承载；副本迁移同样触发 | §1 | 图 1 |
| 重平衡风暴由资源争用引发而非协议本身 | 需存在心跳/拉取超时阈值；低负载下不必然触发 | §1.1 | 图 1 |
| Ledger 分段把扩容变成元数据切换 | 已有 Ledger 不迁移；新 Ledger 才纳入新 Bookie | §2.1 | 图 2 |
| Journal/EntryLog 双盘隔离冷热 I/O | 需独立物理设备与 I/O 队列；共用控制器时隔离减弱 | §3 | 图 3 |
| 扩容开销与历史数据体积脱钩 | 仅指历史数据搬迁；副本同步与跨机房复制仍计费 | §4 | 代码仿真 |
| 存算分离以运维复杂度换弹性 | 组件更多、故障域更分散；规模稳定时收益收窄 | §5 | 表 1 |

---

## 参考资料

- Apache Pulsar Architecture: Storage and Compute Separation: <https://pulsar.apache.org/docs/>
- Junqueira, F. P., et al. (2013). Apache BookKeeper: High-Performance Distributed Write-Ahead Log. USENIX ATC 2013.
- Apache BookKeeper Ledger Storage & Journal Consistency: <https://bookkeeper.apache.org/>
- 站内关联：[Kafka 4.1 Queues：不数分区也能点对点](/writing/kafka-queues-share-groups)

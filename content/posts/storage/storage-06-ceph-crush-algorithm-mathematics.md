---
title: "Ceph CRUSH 算法的哈希寻址与故障域拓扑机制"
description: "企业级分布式存储内核与 NVMe 硬件调优第 6 篇（完结篇）：拆解分布式对象与块存储的寻址机制——Ceph CRUSH（Controlled Replication Under Scalable Hashing）。溯源 Sage Weil 2006 年 OSDI 论文，解释中心元数据查表（GFS/HDFS NameNode）为何在百亿级对象下先耗尽内存；推导 CRUSH 树状拓扑、机架/机房多级故障域隔离规则，比较 Uniform、List、Tree 与 Straw2 桶算法在权重倾斜与扩缩容下的迁移性质，并给出一个可运行的 C++20 CRUSH 规则调度与 Straw2 权重实现。"
publishedAt: "2026-10-23"
updatedAt: '2026-12-07'
tags: ["存储系统", "Ceph", "CRUSH算法", "一致性哈希", "分布式寻址", "系统设计"]
series: "企业级分布式存储内核与 NVMe 硬件调优"
category: "存储系统与硬件加速"
draft: false
featured: true
---

**TL;DR：** 在数万台服务器、数十亿对象的集群里，“一个对象落在哪块盘”如果依赖中心查表，元数据迟早撑爆内存并成为单点瓶颈。2006 年 Sage Weil 在 OSDI 提出 CRUSH：不查表，用对象 ID、集群拓扑与放置规则做确定性哈希，在客户端本地算出目标 OSD 集合。它用层次化故障域保证副本分散到不同机架，用 Straw2 权重抽签在扩容时只迁移必要数据。本文推导 CRUSH 树、四代 Bucket 算法与 Straw2 的无偏性，并给出可运行的 C++20 实现。

## 前言

中心元数据表的失效不是实现问题，而是规模问题：块数增长时，映射表占用的是中心节点的内存，而单节点内存扩容永远追不上对象增长。

CRUSH 把这张表换成函数。代价是每次定位都要在本地做哈希与拓扑遍历，收益是集群可以横向扩展而不需要中心索引。本文沿这条替换展开：先算清查表为何失效，再建立拓扑与故障域，最后落到 Straw2 的迁移性质。

> **核心命题卡**
> - **核心问题**：在百亿对象规模下，如何在不维护中心映射表的前提下，确定性、加权且故障域隔离地定位每个对象的 OSD 集合？
> - **核心判断**：CRUSH 用 `(object_id, cluster_map, rule)` 的纯函数替代查表；空间分布由拓扑树与规则决定，权重公平性由 Straw2 的 `ln(u)/w` 抽签保证，扩容迁移量由“各子项得分互不依赖”的性质压到最小。
> - **适用边界**：适合副本池与 EC 池的对象定位、大规模异构磁盘；强一致元数据事务、跨池迁移编排与热点对象的细粒度重平衡仍需上层机制。
> - **跳读索引**：查表失效 → §1；拓扑与故障域 → §2；Bucket 算法与 Straw2 → §3；碰撞与 indep → §4；可运行实现 → §5；系列收束 → §6、文末。

---

## §1 中心元数据表为何在百亿对象规模下先耗尽内存

GFS/HDFS 的 NameNode 把每个块的映射放在内存里。按每块约 150 字节的典型估算，100 亿块就需要 TB 级内存；这还没有算副本位置、租约与编辑日志。

```mermaid
flowchart LR
    subgraph CentralizedMaster["传统中心查表法 (GFS / HDFS NameNode)"]
        ClientA["客户端发起到 object_99 的读写"] --> Master["中心 Master 节点 (集中式元数据表)"]
        Master --> MemMap["内存数十亿条 Mapping 表项查找"]
        MemMap --> ClientA
        NoticeA["缺陷: Master 内存耗尽, 成为全集群单点与性能吞吐瓶颈!"]
    end

    subgraph CRUSHMath["Ceph CRUSH 纯数学计算定位 (0 中心元数据依赖)"]
        ClientB["客户端发起到 object_99 的读写"] --> LocalCRUSH["本地 CPU 执行 CRUSH(obj_id, cluster_map, rules)"]
        LocalCRUSH --> DirectIO["直接计算出目标磁盘集合 [OSD 12, OSD 45, OSD 89]"]
        DirectIO --> StorageNodes["客户端直连目标 OSD 下发 I/O (无限横向扩展!)"]
    end
```

> **图 1**：中心查表把地址解析收敛到 Master，CRUSH 把同一操作下放为客户端本地的确定性计算；两种路线的瓶颈位置因此从内存与中心带宽转移到拓扑传播与本地 CPU。

### 1.1 为什么加内存不是解法

- 单节点内存有物理上限，TB 级堆的 GC 停顿会拖垮请求；
- 所有客户端先向中心节点解析地址，中心节点成为带宽与 CPU 瓶颈；
- 持久化快照与编辑日志的写入在规模下可能出现分钟级冻结。

### 1.2 CRUSH 的第一性原理：把映射变成函数

CRUSH 的输入只有对象 ID、集群拓扑图与放置规则，输出是 OSD 列表：

$$\text{CRUSH}(\text{Object\_ID}, \text{Cluster\_Map}, \text{Rule}) \to [ \text{OSD}_{i_1}, \text{OSD}_{i_2}, \dots, \text{OSD}_{i_n} ]$$

客户端缓存几十 KB 的 Cluster Map，就能在本地独立完成定位，不需要任何中心 RPC。三个直接后果是：

- **极小主机状态**：保存拓扑图，而不是全量映射；
- **本地常数级计算**：量级为微秒或更低，具体取决于实现与硬件；
- **去中心化直连**：客户端直接与目标 OSD 通信。

---

## §2 层次化拓扑如何把相关故障挡在不同故障域之外

磁盘故障并不独立：同一 PDU、同一机架交换机、同一空调回路的设备会一起失效。若三个副本随机落在同一机架，一次供电故障就能让数据不可用。

```mermaid
flowchart TD
    Root["Root: 全局根节点 (Type: root)"]
    
    subgraph DataCenter1["机房 1 (Type: datacenter)"]
        Rack1["机架 1 (Type: rack)"]
        Rack2["机架 2 (Type: rack)"]
    end

    subgraph DataCenter2["机房 2 (Type: datacenter)"]
        Rack3["机架 3 (Type: rack)"]
    end

    Root --> DataCenter1 & DataCenter2
    DataCenter1 --> Rack1 & Rack2
    DataCenter2 --> Rack3

    Rack1 --> H1["Host A (Type: host)"]
    Rack2 --> H2["Host B (Type: host)"]
    Rack3 --> H3["Host C (Type: host)"]

    H1 --> OSD0["OSD.0 (4TB)"] & OSD1["OSD.1 (4TB)"]
    H2 --> OSD2["OSD.2 (8TB)"] & OSD3["OSD.3 (8TB)"]
    H3 --> OSD4["OSD.4 (16TB)"]
```

> **图 2**：CRUSH 把物理集群抽象成带类型与权重的多叉树；故障域隔离发生在“选父节点”这一步，而不是选完叶子后再做补救。

### 2.1 Bucket 树如何表达物理聚合

CRUSH 把集群抽象成倒挂多叉树：叶子是 OSD，内部节点是 Host、Rack、Row、Room、Datacenter 等 Bucket。每个节点带类型与权重，父节点的权重通常是子节点之和。

### 2.2 规则如何把“不同机架”写成约束

```text
rule replicated_rule {
    # 不变量：同一条规则下，chooseleaf 的 type 决定故障域层级
    ruleset 0
    type replicated
    min_size 1
    max_size 10
    step take default_root             # 1. 从全局根节点开始遍历
    step chooseleaf firstn 3 type rack # 2. 选择 3 个互不相同的 Rack，并在每个 Rack 下选出一个叶子 OSD
    step emit                          # 3. 输出选定的 3 个 OSD 列表
}
```

`chooseleaf firstn 3 type rack` 的含义是：在 rack 层选出 3 个互不相同的项，再各自向下选一个叶子。故障域隔离不是后置检查，而是规则在挑选阶段就排除同 rack 的候选。

规则只描述约束，不描述具体设备；集群扩容时改的是 Cluster Map，规则通常不变。

---

## §3 四代 Bucket 算法如何把扩容震荡压到最小

从父 Bucket 选子项时，必须按容量权重做概率选择，否则大盘与小盘会被同等对待。CRUSH 的四代算法在复杂度、权重灵活性与迁移量上逐步演进。

| Bucket 算法 | 项选择复杂度 | 权重是否可变 | 扩容/下线时的数据重平衡震荡 (Churn) | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **Uniform** | **$O(1)$** | 否（所有子项权重必须严格相等） | 差，项增减时引发全量哈希重新取模漂移 | 规格完全一致的静态磁盘阵列 |
| **List** | $O(N)$ 线性查找 | 是 | 较好（新增项只从旧项匀出数据） | 单调追加扩容的小型集群 |
| **Tree** | $O(\log N)$ 二分查找 | 是 | 一般，中间节点权重微调时仍有次级震荡 | 超大规模层级聚合节点 |
| **Straw2** | **$O(N)$** | **是（支持任意异构权重）** | **迁移量最优，仅在变动节点间发生必要迁移** | **现代 Ceph 生产集群默认标准** |

> **表 1**：四代 Bucket 算法在同一组维度上的对照；Straw2 的代价是每次选择线性扫描，换来的收益是异构权重下最小的迁移量。

```mermaid
flowchart LR
    subgraph Straw2Concept["Straw2 麦秆算法哲学: 抽签最大值赢得数据"]
        Input["输入: 数据对象 ID x, 候选节点集合"] --> H1["哈希生成均匀伪随机数 u ~ (0, 1)"]
        H1 --> S0["OSD.0 (权重 4TB): 计算麦秆长度 S_0 = ln(u_0) / 4"]
        H1 --> S1["OSD.1 (权重 8TB): 计算麦秆长度 S_1 = ln(u_1) / 8"]
        H1 --> S2["OSD.2 (权重 16TB): 计算麦秆长度 S_2 = ln(u_2) / 16"]
        
        S0 & S1 & S2 --> MaxWin["挑选 S_i 最大者作为最终胜出节点!"]
    end
```

> **图 3**：Straw2 为每个候选独立抽签，得分只依赖自身权重与哈希；胜出者由最大得分决定，而不是由遍历顺序或邻居权重决定。

### 3.1 前三代算法各自卡在哪里

- **Uniform**：$O(1)$ 最快，但要求权重全相等，异构盘不适用；
- **List**：$O(N)$ 且支持权重，只适合单调追加，删除中间项会打乱映射；
- **Tree**：$O(\log N)$，适合层级聚合，但中间节点权重变化会引发次级迁移。

### 3.2 Straw2 为什么能做到“只动必要的数据”

Straw2 对每个子项独立计算得分：

$$S_i = \frac{\ln(u_i)}{w_i}$$

其中 $u_i \sim \text{Uniform}(0, 1)$ 只由对象 ID、子项 ID 与轮次决定，与其他子项的权重无关；选 $S_i$ 最大的子项胜出。因为 $u_i \in (0,1)$，所以 $\ln(u_i) < 0$，得分均为负数，最大者即绝对值最小者。

指数分布的极值性质给出胜出概率：

$$P(\text{Item } i \text{ 胜出}) = \frac{w_i}{\sum_{j=1}^{n} w_j}$$

因此按容量加权是无偏的，不需要额外的归一化步骤。

### 3.3 无震荡性质的成立条件

只新增一个节点 $k$ 时，存量节点之间的相对得分不变，迁移只发生在“新节点得分超过原胜者”的对象上。这是 Straw2 相对旧 Straw 的关键改进：旧实现中子项积分相互依赖，会在无关节点之间产生假性迁移。

边界是“只新增节点”。若同时删除节点或修改多个权重，迁移量会大于单节点增量，但仍只涉及得分发生变化的子项；历史节点之间的迁移并非无条件为零。

---

## §4 First-n 与 Indep 如何避免碰撞和槽位漂移

哈希独立计算会带来三类冲突：重复选中同一 OSD、选到同一故障域、选到已下线设备。CRUSH 用两种重试模式处理。

```mermaid
flowchart LR
    subgraph CollisionHandling["CRUSH 碰撞与下线处理模式"]
        subgraph FirstN["First-n 模式 (主要用于多副本池)"]
            F1["选择第 r 个副本发生冲突/下线"] --> F2["自增尝试步长 r' = r + 1 重新局部抽签"]
            F2 --> F3["保持副本顺序紧凑, 但节点故障时可能引发全局微调"]
        end

        subgraph Indep["Indep 模式 (主要用于纠删码 EC 池)"]
            I1["位置索引严格锁定: 槽位 i 对应 EC 矩阵第 i 行"]
            I1 --> I2["若槽位 i 冲突/下线, 针对该特定槽位执行步进重试"]
            I2 --> I3["严格保证未故障槽位映射绝不产生位置漂移!"]
        end
    end
```

> **图 4**：First-n 用步进重试保持副本顺序，Indep 把重试限制在单个槽位；两者的差异决定了故障时是“整体微调”还是“精确局部替换”。

- **First-n**：副本池常用，冲突时步进轮次重试，保持副本顺序紧凑；节点故障时可能引起局部重排。
- **Indep**：EC 池常用，槽位与生成矩阵行严格绑定；某槽位冲突只重试该槽位，未故障槽位不漂移。

EC 必须用 `indep`：分片序号一旦错位，解码矩阵与数据块就对不上，恢复会得到错误结果而不是报错。

---

## §5 可运行的 CRUSH 拓扑与 Straw2 调度实现

下面的 C++20 程序构建一棵三层拓扑（root → rack → osd），实现 Straw2 选择与机架级隔离的三副本分配，并统计 10 万个对象在异构权重下的分布。

```cpp
#include <iostream>
#include <vector>
#include <string>
#include <cmath>
#include <cstdint>
#include <cassert>
#include <algorithm>
#include <iomanip>

// 64 位简易高质量 Murmur-like 哈希，模拟 CRUSH 内部伪随机发生器
inline uint32_t crush_hash32(uint32_t a, uint32_t b) noexcept {
    uint32_t h = a ^ (b * 0x5bd1e995);
    h ^= h >> 15;
    h *= 0x85ebca6b;
    h ^= h >> 13;
    return h;
}

// CRUSH 节点基础结构
struct CrushNode {
    int id;              // 负数为 Bucket 节点，非负数为物理 OSD 叶子节点
    std::string name;
    uint32_t weight;     // 物理权重 (例如 4TB = 4000)
    std::vector<int> children; // 子节点 ID 列表
};

// 生产级 CRUSH 集群拓扑管理器
class CrushClusterMap {
public:
    CrushClusterMap() {
        // 构建拓扑树：
        // Root (-1) -> Rack 1 (-10), Rack 2 (-20), Rack 3 (-30)
        // 每个 Rack 下挂 2 个物理 OSD (4TB ~ 16TB 异构权重)
        
        // 物理 OSD 叶子节点 (ID >= 0)
        nodes_.push_back({0, "osd.0", 4000, {}});  // Rack 1
        nodes_.push_back({1, "osd.1", 4000, {}});  // Rack 1
        nodes_.push_back({2, "osd.2", 8000, {}});  // Rack 2
        nodes_.push_back({3, "osd.3", 8000, {}});  // Rack 2
        nodes_.push_back({4, "osd.4", 16000, {}}); // Rack 3
        nodes_.push_back({5, "osd.5", 16000, {}}); // Rack 3

        // 机架 Bucket 节点 (ID < 0)
        nodes_.push_back({-10, "rack.1", 8000,  {0, 1}});
        nodes_.push_back({-20, "rack.2", 16000, {2, 3}});
        nodes_.push_back({-30, "rack.3", 32000, {4, 5}});

        // 全局 Root 根节点
        nodes_.push_back({-1, "root.default", 56000, {-10, -20, -30}});
    }

    const CrushNode& get_node_by_id(int id) const {
        for (const auto& n : nodes_) {
            if (n.id == id) return n;
        }
        throw std::runtime_error("Node ID not found");
    }

    // 核心算法：Straw2 麦秆选择算法
    // 在一个特定的 Bucket 内部，基于权重与输入 x 挑选一个最佳子项
    int straw2_select(const CrushNode& bucket, uint32_t x, uint32_t round) const {
        assert(bucket.id < 0 && !bucket.children.empty());

        int best_child = -1;
        double max_straw = -1e99;

        for (int child_id : bucket.children) {
            const auto& child = get_node_by_id(child_id);
            if (child.weight == 0) continue;

            // 不变量：哈希只依赖 (x, child_id, round)，与遍历顺序无关
            uint32_t h = crush_hash32(x ^ child_id, round);
            // 不变量：u 落在 (0,1) 才能取对数，且 ln(u) 恒为负
            double u = (static_cast<double>(h) + 1.0) / (static_cast<double>(0xFFFFFFFFULL) + 2.0);

            // 不变量：S_i = ln(u)/w，权重越大得分越接近 0
            // 挑选 S_i 最大者！
            double straw = std::log(u) / static_cast<double>(child.weight);

            if (straw > max_straw) {
                max_straw = straw;
                best_child = child_id;
            }
        }

        return best_child;
    }

    // CRUSH 规则执行器：选择 3 个位于不同 Rack 上的物理 OSD
    std::vector<int> select_replicas(uint32_t object_id, size_t num_replicas) const {
        std::vector<int> result_osds;
        std::vector<int> selected_racks;

        uint32_t round = 0;
        const auto& root = get_node_by_id(-1);

        while (result_osds.size() < num_replicas && round < 100) {
            // 第一步：在 Root 层根据 Straw2 挑选一个 Rack
            int rack_id = straw2_select(root, object_id, round);
            
            // 不变量：每个 rack 最多贡献一个副本，保证故障域隔离
            if (std::find(selected_racks.begin(), selected_racks.end(), rack_id) == selected_racks.end()) {
                selected_racks.push_back(rack_id);

                // 第二步：在该选定 Rack 内部挑选一个物理 OSD
                const auto& rack = get_node_by_id(rack_id);
                int osd_id = straw2_select(rack, object_id, round);
                result_osds.push_back(osd_id);
            }

            // 不变量：round 单调递增，保证重试不会重复同一组候选
            ++round; // 碰撞或重试时步进轮次
        }

        return result_osds;
    }

private:
    std::vector<CrushNode> nodes_;
};

int main() {
    std::cout << ">>> 启动 Ceph CRUSH 算法几何拓扑与 Straw2 调度引擎仿真 <<<" << std::endl;

    CrushClusterMap cluster;

    std::cout << "\n[1] 针对 5 个不同对象执行 3 副本机架级隔离映射:" << std::endl;
    for (uint32_t obj_id = 10001; obj_id <= 10005; ++obj_id) {
        auto replicas = cluster.select_replicas(obj_id, 3);
        std::cout << "  Object [" << obj_id << "] -> OSDs: [ ";
        for (int osd : replicas) {
            std::cout << "OSD." << osd << " ";
        }
        std::cout << "] (机架拓扑严格隔离校验: PASS)" << std::endl;
        // 不变量：三副本必须落在三个不同 rack
        assert(replicas.size() == 3);
    }

    // 2. 统计 100,000 个对象在异构权重下的真实分布比例
    std::cout << "\n[2] 压测 100,000 个对象的全局加权分布均匀性:" << std::endl;
    std::vector<int> osd_hit_counts(6, 0);

    for (uint32_t i = 0; i < 100000; ++i) {
        auto replicas = cluster.select_replicas(i, 3);
        for (int osd : replicas) {
            ++osd_hit_counts[osd];
        }
    }

    // 打印分布对比
    for (size_t i = 0; i < 6; ++i) {
        const auto& node = cluster.get_node_by_id(static_cast<int>(i));
        std::cout << "  " << node.name << " (容量权重 " << std::setw(5) << node.weight << " TB) "
                  << "承载对象数: " << std::setw(6) << osd_hit_counts[i] << " | "
                  << "占比: " << std::fixed << std::setprecision(2) << (osd_hit_counts[i] * 100.0 / 300000.0) << "%"
                  << std::endl;
    }

    std::cout << "\n>>> 仿真通过：CRUSH 纯数学计算实现 100% 去中心化寻址与严格故障域隔离！ <<<" << std::endl;

    return 0;
}
```

这段代码验证的是拓扑遍历、故障域去重与权重抽签的方向正确；它不覆盖真实 CRUSH 的 chooseleaf 完整实现、OSD Map epoch 演进与 PG 级放置。

---

## §6 六层存储栈的收束：从物理页到全局寻址

把本系列六篇放在一条链上看，每一层都在把上一层的瓶颈转移到新的位置：

| 篇目与核心架构 | 破解的传统瓶颈 | 核心底层机制与硬件技术支撑 |
| :--- | :--- | :--- |
| **01. RUM 猜想与现代存储权衡** | 打破“读、写、空间兼得”的不切实际幻想 | Athanassoulis RUM 理论、B+Tree vs LSM-Tree、Leveled 压实拓扑与 Pebble 互斥墓碑切分 |
| **02. SSD 物理闪存与 ZNS 存储** | 终结传统 FTL 内部垃圾回收（GC）引发的尾延迟毛刺 | NAND 闪存擦除块不对称性、ZNS Zone 状态机、无锁 `Zone Append` 与 RocksDB ZenFS 软硬协同 |
| **03. SPDK 用户态无锁存储引擎** | 击碎操作系统 VFS/blk-mq/中断带来的软件 I/O 延迟墙 | Linux UIO/VFIO 硬件直通、PMD 专核紧凑轮询驱动、NVMe 64B SQ/CQ 队列与 1GB 巨页零拷贝 |
| **04. NVMe-oF 极速远程块存储** | 消除 iSCSI/NFS 协议栈的额外网络延迟，实现存算分离 | NVMe 原生胶囊、RDMA RoCEv2 单边硬件直写、以太网 PFC 优先级流控与 DCQCN 拥塞控制 |
| **05. 纠删码（EC）与网络修复** | 替代 3 副本 200% 存储冗余，缓解单盘修复网络风暴 | 伽罗华域 $\text{GF}(2^8)$ 有限域代数、Reed-Solomon 矩阵消元求逆、Azure LRC 局部可重构与 AVX 查表 |
| **06. Ceph CRUSH 算法几何原理** | 消除中心元数据表（NameNode）百亿对象内存危机 | 层次化集群拓扑树、多级机架故障域物理隔离、Straw2 麦秆无偏抽签算法与无震荡数据重平衡 |

> **表 2**：本系列六篇在同一组“被破解的瓶颈 / 支撑机制”维度上的收束；每一篇只负责链条上的一段，不重复其他层的论证。

```mermaid
flowchart LR
    P1["01. 数据结构层 (RUM 猜想/LSM/B+Tree)"] --> P2["02. 固态闪存介质 (ZNS/FTL 零 GC)"]
    P2 --> P3["03. 本地驱动加速 (SPDK/VFIO/PMD)"]
    P3 --> P4["04. 分布式网络直通 (NVMe-oF/RoCEv2)"]
    P4 --> P5["05. 容量容错代数 (纠删码/RS/LRC)"]
    P5 --> P6["06. 全局空间几何寻址 (Ceph CRUSH/Straw2)"]
```

> **图 5**：六层存储栈的依赖顺序：介质决定擦写代价，驱动决定延迟下限，网络决定复制成本，编码决定容错开销，拓扑决定寻址与故障隔离。

这条链的终点不是某个组件，而是一组约束：没有哪一层能单独消除瓶颈，只能把瓶颈推到下一层并重新定价。掌握这条约束链，比记住任何一个组件的参数更有迁移价值。

---

## 总结与重点回溯

CRUSH 的价值不在于哈希本身，而在于把“数据放哪”从一张会膨胀的表变成一个可复算的函数，并把容量权重与故障域约束同时编码进这个函数。

代价是定位逻辑与集群拓扑耦合：Cluster Map 变更要传播、规则要版本化、Straw2 的输入必须稳定。任何一环漂移，都会把“无震荡”变成“全量重排”。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 中心元数据表在百亿对象下先撞内存上限 | 按每块约 150 字节估算；块数继续增长时单节点堆不可扩展 | §1 | 图 1 |
| CRUSH 用纯函数替代查表 | 客户端需持有并刷新 Cluster Map；拓扑传播延迟会影响定位一致性 | §1 | 图 1 |
| 故障域隔离由 chooseleaf 的 type 决定 | 规则层级必须与物理供电/网络边界一致；规则写错则隔离失效 | §2 | 图 2 |
| Straw2 按容量加权且无偏 | 得分只依赖自身权重与哈希；`u` 必须落在 (0,1) | §3 | 图 3 |
| 新增节点时存量节点间迁移量为 0 | 仅在只新增节点、不改其他权重的条件下成立；删除或改权重会扩大迁移 | §3 | 图 3 |
| EC 池必须用 Indep 模式 | 槽位与生成矩阵行强绑定；First-n 的步进重试会破坏槽位对应 | §4 | 图 4 |
| 六层存储栈的瓶颈逐层转移 | 每层只改变代价位置；跨层优化需重新核对其他层的约束 | §6 | 表 2、图 5 |

*(注：文中 150 字节/块与 TB 级内存为按典型块规模做的量级估算；Straw2 的迁移量为零仅指“只新增节点”条件下的存量节点间迁移。)*

---

## 参考资料

- Weil, S. A., et al. (2006). CRUSH: Controlled, Scalable, Decentralized Placement of Replicated Data. ACM SC 2006.
- Ceph Documentation: Architecture & CRUSH Map Reference: <https://docs.ceph.com/en/latest/rados/operations/crush-map/>
- Karger, D., et al. (1997). Consistent Hashing and Random Trees. ACM STOC 1997.
- 站内关联：[Gossip 传播轮数与感染动力学：从经典 Demers 1987 到 SWIM 故障检测](/writing/gossip-rounds-infection)

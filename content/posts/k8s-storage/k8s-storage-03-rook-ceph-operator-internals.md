---
title: "Rook-Ceph 的 CRUSH 算法、BlueStore 引擎与 CRD 控制循环"
description: "云原生存储与 K8s 有状态集群实战第 3 篇：如何在 Kubernetes 上自建工业级、高并发的分布式存储池？深度拆解 CNCF 毕业项目 Rook 如何将复杂的 Ceph 分布式存储集群彻底云原生化。剖析 Rook Operator 的声明式控制循环、Ceph MON（Paxos 共识）与 OSD（裸盘管理）编排体系，解构 BlueStore 引擎绕过 Linux PageCache 直接写裸盘的微观 I/O 链路，以及 CRUSH Map 算法消除中心元数据瓶颈的数学确定性。"
publishedAt: "2026-12-01"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "Rook"
  - "Ceph"
  - "分布式存储"
  - "BlueStore"
  - "CRUSH"
  - "云原生存储"
series: "云原生存储与 K8s 有状态集群实战"
featured: false
draft: false
---

**TL;DR：** 在自建机房与私有云场景下，Kubernetes 上的软件定义存储是必经之路，而 Ceph 统一提供块、文件与对象三类接口。难点不在部署，而在把 MON 仲裁、OSD 裸盘编排与 CRUSH 寻址改造成声明式控制循环。本文拆解 Rook Operator 如何以 CRD 收敛 Ceph 生命周期，并解释 BlueStore 绕过 PageCache 的 I/O 路径与 CRUSH 消除中心元数据的机制边界。

## 前言

传统无状态服务容器化只需要镜像与 Deployment，但 Ceph 是高度底层的分布式系统。把它搬进 Kubernetes，会同时撞上四类约束：物理设备纳管、MON 的稳定网络身份、故障域拓扑映射，以及容器文件系统带来的双重 I/O 开销。

这些约束不是安装脚本能解决的，它们分别落在控制面、数据面与寻址层。本文按这条主线推进：先看 Rook 如何编排守护进程，再看 BlueStore 如何改写本地 I/O，最后看 CRUSH 如何用计算替代中心元数据。

> **核心命题卡**
> - **核心问题**：Rook-Ceph 如何在 Kubernetes 中同时解决物理设备纳管、共识身份稳定、裸盘 I/O 与无中心寻址四类约束？
> - **核心判断**：Rook 的价值不在“把 Ceph 装进容器”，而在把 Ceph 的物理拓扑与生命周期翻译成声明式 CRD；BlueStore 与 CRUSH 则分别消除了本地文件系统与中心元数据两个瓶颈。
> - **适用边界**：适用于需要自建块、文件或对象存储的集群；托管云盘已满足需求或团队无力承担 Ceph 运维复杂度时，不应引入。
> - **跳读索引**：容器化约束 → §1；控制面编排 → §2；BlueStore I/O → §3；CRUSH 寻址 → §4；CRD 落地 → §5；总结反查 → §末。

---

## §1 Ceph 容器化的四类约束无法靠安装脚本收敛

传统无状态微服务容器化只需要打个 Docker 镜像、写个 Deployment。但 Ceph 是一个高度底层的分布式系统，将其搬上 Kubernetes 面临四类互相独立的约束：

```mermaid
flowchart TD
    subgraph TraditionalCephPains["传统 Ceph 容器化四大挑战"]
        C1["挑战 1: 物理设备发现<br/>(如何让 Pod 直接穿透纳管宿主机裸 NVMe/SATA 硬盘?)"]
        C2["挑战 2: Paxos 仲裁网络持久性<br/>(MON 节点必须保持稳定的 IP 与网络身份，IP 漂移引发脑裂)"]
        C3["挑战 3: 故障域物理拓扑映射<br/>(机架、主机、机房必须精确映射进 CRUSH Map，防止单机架断电瘫痪)"]
        C4["挑战 4: 性能极限压榨<br/>(容器 OverlayFS 会引发双重文件系统开销，必须实现裸块直写)"]
    end
```

> **图 1**：Ceph 容器化的四类约束分别落在设备纳管、共识网络、故障域拓扑与本地 I/O 路径上，任何一层处理不当都会把问题推迟到生产故障。

**Rook** 的核心价值，正是作为 **Ceph 的专家级数字孪生 Operator**，自动将 Kubernetes 的节点、标签、PV 与 Ceph 的底层物理抽象进行对齐。

---

## §2 Operator 用一个控制循环收敛 MON、MGR、OSD 与 CSI

在 Kubernetes 中部署 Rook-Ceph 后，系统由 Operator 控制循环统一编排四类核心守护进程：

```mermaid
flowchart TD
    subgraph K8sControlPlane["Kubernetes 控制面"]
        CRD["CephCluster CRD"] --> RookOp["Rook-Ceph Operator (Reconciliation)"]
    end

    subgraph CephClusterTopology["Ceph 分布式存储集群内部结构"]
        direction TB
        
        subgraph MONQuorum["MON 监控法定人数 (Paxos 共识, 通常 3/5 副本)"]
            MON1["mon-a"] <--> MON2["mon-b"] <--> MON3["mon-c"]
        end

        subgraph MGRDaemons["MGR 管理与指标收集"]
            MGR1["mgr-a (Active)"]
            MGR2["mgr-b (Standby)"]
        end

        subgraph OSDDaemons["OSD 数据守护进程 (每个对应一块物理裸盘)"]
            OSD1["osd-0 (Node A: /dev/nvme0n1)"]
            OSD2["osd-1 (Node B: /dev/nvme0n1)"]
            OSD3["osd-2 (Node C: /dev/nvme0n1)"]
        end

        subgraph CSIInterface["上层接入驱动 (CSI Plugin)"]
            RBD["Ceph-CSI RBD (块存储)"]
            CephFS["Ceph-CSI CephFS (共享文件)"]
        end
    end

    RookOp === MONQuorum
    RookOp === MGRDaemons
    RookOp === OSDDaemons
    CSIInterface --> MONQuorum
    CSIInterface --> OSDDaemons
```

> **图 2**：Operator 只面向 CRD 收敛期望状态，MON、MGR、OSD 与 CSI 各自承担共识、指标、数据与接入职责，控制面与数据面因此解耦。

### 2.1 各核心组件的权责边界

- **MON（Monitor）**：集群的“真理之源”。维护全局的 Cluster Map（包括 MonMap、OSDMap、PGMap、CRUSH Map）。它基于 **Paxos 强一致性共识算法**运行，通常部署 3 或 5 个奇数副本，负责在节点宕机时进行仲裁并推进集群状态；
- **MGR（Manager）**：负责集群指标暴露（Prometheus Metrics）、仪表盘（Dashboard）管理、自动均衡（Balancer）与模块化插件扩展；
- **OSD（Object Storage Daemon）**：真正存放物理数据的底层守护进程。**一块物理 SSD/NVMe 硬盘对应一个独立的 OSD 进程**。OSD 之间通过双向心跳监控彼此健康，并在后台自动执行数据复制（Replication）、重平衡（Rebalance）与坏盘擦除编码恢复（Erasure Coding Recovery）。

---

## §3 BlueStore 以 O_DIRECT 直写裸盘，消除 PageCache 双写

在早期 Ceph（FileStore 时代），OSD 是建立在普通 Linux 本地文件系统（如 XFS）之上的。这意味着一个客户端写操作必须经历：
`Ceph 写入 -> XFS Journal 写入 -> XFS PageCache -> 底层磁盘`。
这引发了灾难性的**写放大（Write Amplification）**与双重日志开销。

现代 Ceph（也是 Rook 强制推行的标准）全面采用了 **BlueStore 引擎**：

```mermaid
flowchart TD
    subgraph BlueStoreEngine["BlueStore 裸盘存储引擎内核"]
        direction TB
        
        WriteReq["客户端写入数据请求 (Object Data)"] --> Allocator["Space Allocator (BlueStore 内存空间分配器)"]
        
        subgraph DirectDiskIO["裸块设备直写 (完全绕过 Linux PageCache)"]
            Allocator -->|"Direct I/O (O_DIRECT)"| RawDisk["物理 NVMe 裸块设备 (/dev/nvmeX)"]
        end

        subgraph BlueFS["BlueFS (微型内嵌文件系统)"]
            Metadata["对象元数据 / Inode / 校验和"] --> RocksDB["内嵌 RocksDB (LSM-Tree)"]
            RocksDB --> BlueFSImpl["BlueFS 驱动"]
            BlueFSImpl --> WALDisk["预写日志 (WAL) & DB 分区 (可置于极速 Optane 盘)"]
        end
    end
```

> **图 3**：BlueStore 用 O_DIRECT 直写裸块设备，并把对象元数据交给 RocksDB on BlueFS，从而移除本地文件系统的日志与 PageCache 双重开销。

### 3.1 BlueStore 的三大核心设计原则

1. **彻底告别本地文件系统（Bypassing VFS & PageCache）**：
   BlueStore 直接使用 `O_DIRECT` 标志打开底层块设备，**自行管理裸盘上的扇区与块空间分配**，完全消除了 Linux 操作系统 PageCache 刷脏页停顿与文件系统锁竞争；
2. **元数据归宿：RocksDB on BlueFS**：
   Ceph 对象的海量元数据（如 Object Key、属性、分片列表、CRC32 校验和）不再以零碎的小文件存储，而是写入一个专门定制的高性能 LSM-Tree 引擎——**RocksDB**。为了让 RocksDB 能够运行在裸设备上，Ceph 专门写了一个微型的极简只读/只追加文件系统——**BlueFS**；
3. **消除双写日志（No Double-Write Penalty）**：
   对于大块写入，BlueStore 采用写时复制（Copy-on-Write）技术，直接将数据写入裸设备的新空闲块中，随后仅向 RocksDB 提交元数据指针变更，彻底消除了传统 Journal 的双写性能惩罚。

---

## §4 CRUSH 用哈希与拓扑规则替代中心元数据表

绝大多数分布式文件系统（如 HDFS、GFS）都依赖一个集中的元数据节点（如 NameNode）记录“文件 A 存放在节点 1 和节点 2”。当集群扩展到百 PB 级别、数十亿小文件时，**中心元数据节点必定成为内存耗尽与单点瓶颈的灾难现场**。

Ceph 采用了 **CRUSH（Controlled Replication Under Scalable Hashing）算法**，实现了：**无需查表，通过纯数学计算直接定位数据物理位置**。

```mermaid
flowchart LR
    Obj["数据对象 (如 my-photo.jpg)"] --> Hash["一致性哈希: H(obj_id)"]
    Hash --> PG["映射到归置组 PG (Placement Group)"]
    PG --> CRUSH["输入: PG_ID + CRUSH Map + 故障域规则"]
    CRUSH -->|"纯数学计算 (无需查表，纳秒级)"| OSDs["精确输出 3 个物理 OSD: [osd.2, osd.8, osd.15]"]
```

> **图 4**：CRUSH 以对象哈希先落到 PG，再由 PG 与 CRUSH Map 计算 OSD 列表，全程不依赖中心查找表。

### 4.1 CRUSH 的三层映射流水线

1. **第一层：对象映射到归置组（Object $\rightarrow$ PG）**
   Ceph 将全量数据在逻辑上打散到固定数量的**归置组（Placement Group, PG）**中：
   $$\text{PG\_ID} = \text{Hash}(Object\_Name) \pmod{\text{Total\_PG\_Count}}$$
2. **第二层：CRUSH 伪随机加权选择（PG $\rightarrow$ OSD List）**
   CRUSH 算法将 `PG_ID` 与代表集群物理拓扑的 **CRUSH Map** 作为输入，沿着物理树状结构进行层层过滤：
   $$\text{OSD\_List} = \text{CRUSH}(\text{PG\_ID}, \text{CRUSH\_Map}, \text{Rule})$$
3. **第三层：故障域物理隔离强制保障（Failure Domain Enforcement）**
   如果规则配置为 `step chooseleaf firstn 3 type rack`，算法在挑选 3 个物理 OSD 时会**严格保证它们分属于 3 个不同的物理机架（Rack）**。即使机架 A 的供电模块发生火灾全盘断电，剩余的两份数据依然存活在机架 B 和机架 C，从而保证硬件级容灾确定性。

---

## §5 CRD 把容灾不变量写进声明式配置

通过 Rook 提供的声明式 CRD，我们在 Kubernetes 中仅需几十行配置即可拉起一个具备跨机架容灾能力的高性能 Ceph 集群：

```yaml
apiVersion: ceph.rook.io/v1
kind: CephCluster
metadata:
  name: rook-ceph
  namespace: rook-ceph
spec:
  cephVersion:
    image: quay.io/ceph/ceph:v18.2.2 # Ceph Reef 稳定版
  dataDirHostPath: /var/lib/rook
  mon:
    count: 3                       # 不变量：奇数 MON 维持 Paxos 法定人数
    allowMultiplePerNode: false    # 不变量：单节点不得混部多个 MON
  storage:
    useAllNodes: false
    useAllDevices: false
    # 明确指定纳管特定节点的裸 NVMe 物理盘
    nodes:
      - name: "storage-node-01"
        devices:
          - name: "/dev/nvme0n1"   # 自动格式化并初始化为 BlueStore OSD
      - name: "storage-node-02"
        devices:
          - name: "/dev/nvme0n1"
      - name: "storage-node-03"
        devices:
          - name: "/dev/nvme0n1"
---
apiVersion: ceph.rook.io/v1
kind: CephBlockPool
metadata:
  name: replicapool
  namespace: rook-ceph
spec:
  failureDomain: host             # 不变量：副本分散到不同主机（生产可设为 rack）
  replicated:
    size: 3                       # 不变量：三副本保证单盘或单节点故障可恢复
```

---

## 总结与重点回溯

Rook 与 Ceph 的结合，本质是把分布式存储的物理约束翻译成 Kubernetes 能持续收敛的声明式状态。Operator 接管 Paxos 仲裁、坏盘替换与版本升级；BlueStore 改写本地 I/O 路径；CRUSH 用计算替代中心元数据。三者分别对应控制面、数据面与寻址层。

下面这张表把四层机制与它们的失效边界收束在一起，便于从结论反查正文。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| Rook 以 Operator 收敛 Ceph 生命周期 | 需要 CRD 与 RBAC 权限；托管服务已满足需求时收益有限 | §1、§2 | 图 1、图 2 |
| MON 必须保持奇数法定人数与稳定网络身份 | 节点 IP 漂移或网络分区会触发仲裁失败 | §2 | 图 2、§5 CRD |
| BlueStore 以 O_DIRECT 绕过 PageCache | 依赖裸盘独占与 BlueFS/RocksDB 元数据路径 | §3 | 图 3 |
| CRUSH 以哈希与拓扑规则定位 OSD | 依赖正确的 CRUSH Map 与故障域规则 | §4 | 图 4 |
| 副本故障域必须显式声明 | failureDomain 配置错误会让副本落在同一故障域 | §5 | §5 CRD |

## 参考资料

- Rook Architecture and Documentation: Cloud-Native Storage Orchestrator for Kubernetes: <https://rook.io/docs/rook/latest/>
- Weil, S. A., et al. (2006). Ceph: A Scalable, High-Performance Distributed File System. OSDI 2006.
- Ceph OSD & BlueStore Internal Storage Engine: <https://docs.ceph.com/en/latest/rados/configuration/bluestore-config-ref/>
- 站内关联：[RocksDB 与 Pebble 存储选型：RUM 猜想下的 LSM-Tree 演进](/writing/storage-01-rum-conjecture-rocksdb-pebble)

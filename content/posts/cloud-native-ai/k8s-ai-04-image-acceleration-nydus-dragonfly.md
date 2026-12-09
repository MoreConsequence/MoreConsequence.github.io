---
title: "Nydus 块级按需加载与 Dragonfly P2P 集群分发"
description: "云原生 AI 算力与大规模大模型调度架构第 4 篇：大模型镜像动辄数十 GB，弹性扩容时上百节点同时全量拉取，会让中心 Registry 带宽与节点磁盘 I/O 同时过载。文章从 OCI 镜像的不可寻址缺陷出发，拆解 Nydus 的元数据与数据块分离、块级按需加载，以及 Dragonfly 基于一致性哈希与流水线切片的 P2P 分发架构，并说明二者联合的收益前提与失效边界。"
publishedAt: "2026-11-20"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "Nydus"
  - "Dragonfly"
  - "镜像加速"
  - "P2P"
  - "大模型冷启动"
  - "AI算力"
series: "云原生 AI 与 K8s 大模型调度内核"
featured: false
draft: false
---

**TL;DR：** 大模型镜像动辄数十 GB，弹性扩容时上百节点同时全量拉取，会把中心 Registry 带宽和节点磁盘 I/O 一起打满，容器初始化从秒级退化到十几分钟。本文从 OCI `tar.gz` 不可寻址的结构缺陷出发，拆解 Nydus 的元数据与数据块分离、按需块加载，以及 Dragonfly 的分片 P2P 调度，并说明二者联合的收益前提与失效边界。

## 前言

传统微服务镜像通常几十到几百 MB，节点几秒就能拉完。镜像分发长期不是瓶颈，于是 OCI 格式里那些为单机 Docker 设计的历史假设，很少被认真审视。

大模型负载推翻了这个前提。CUDA 运行时、PyTorch、编译好的算子轮子与模型权重叠加后，单镜像数十 GB 成为常态；而弹性扩容恰恰要求上百个节点在同一时间窗口内完成启动。本文要回答的是：结构性瓶颈究竟在哪，按需加载与 P2P 分发各自消除了哪一段串行等待。

> **核心命题卡**
> - **核心问题**：数十 GB 的 AI 镜像如何在数百节点并发拉起时，避免中心 Registry 带宽打满与本地全量解压造成的串行停顿？
> - **核心判断**：瓶颈不是单纯的「下载慢」，而是 OCI 镜像把元数据与数据绑成一个必须全量消费的流。Nydus 把元数据剥离为可秒级拉取的 Bootstrap，把数据切成可按偏移寻址的 Chunk；Dragonfly 再把 Chunk 获取从中心单点改写成节点间 P2P 交换。
> - **适用边界**：收益随镜像体积、并发节点数与文件访问局部性上升。小镜像或单节点启动时，按需加载引入的 FUSE 缺页与 P2P 调度开销可能超过收益。
> - **跳读索引**：OCI 结构缺陷 → §1；Nydus 元数据分离与缺页回源 → §2；Dragonfly P2P 调度 → §3；联合路径与测量口径 → §4；containerd 配置 → §5；总结反查 → §末。

---

## §1 OCI 镜像把元数据与数据绑成一条流，随机寻址从一开始就不被支持

OCI（Open Container Initiative）规范沿用了单机 Docker 时代的 `tar.gz` 层格式。它在小镜像上工作良好，在大模型场景里却暴露出一组彼此耦合的结构性缺陷。

```mermaid
flowchart LR
    subgraph OCIFailure["传统 OCI 镜像拉取困境 (串行全量流水线)"]
        R["Registry 中心仓库<br/>(带宽成为单点瓶颈)"] -->|"全量下载 50GB .tar.gz (100% 数据)"| N["节点内存/网络"]
        N -->|"全量解压 .tar.gz (消耗大量 CPU/IO)"| D["本地磁盘 OverlayFS"]
        D -->|"等待全部解压完成"| C["容器启动 (耗时分钟级)"]
    end
```

> **图 1**：OCI 拉取是一条串行链路——全量下载、全量解压、挂载、启动，任何一步都必须等前一步完整结束，节点实际读取比例再低也无法提前启动。

1. **不可寻址，必须 100% 下载**：`tar.gz` 是流式压缩格式。要读取镜像中的任意一个文件，必须先拿到完整字节流并从头解压，无法按字节偏移（Byte-Range Offset）随机定位。
2. **数据冷热严重不均**：镜像里大量内容是测试集、多个 CUDA 版本的静态库与启动路径不会触发的辅助工具。启动阶段真正被读取的文件通常只占总量的一小部分，具体比例取决于框架与启动路径，并不存在通用常数；但格式强迫节点为全部内容付出下载与解压成本。
3. **Registry 网络风暴**：当 KEDA 或 HPA 触发一次性扩容数百副本，每个节点都向同一 Registry 请求同一份完整镜像。按 50GB × 200 副本估算，下行流量就是 10TB 量级，连接池与出口带宽会先于本地磁盘耗尽。

## §2 Nydus 把元数据剥离成 Bootstrap，让挂载不再等待全量数据

Nydus 的核心改动不是压缩算法，而是把镜像重新组织成两层：**元数据（Metadata）与真实数据块（Data Chunks）彻底分离**。

```mermaid
flowchart LR
    subgraph NydusArchitecture["Nydus (RAFSI v6) 块级按需加载机制"]
        Bootstrap["Nydus Bootstrap (仅几 MB)<br/>包含文件目录树、权限、Chunk 索引哈希"]
        Blob["Data Blobs (存放于 S3/Registry)<br/>固定大小的切片数据块 (如 1MB)"]

        Kubelet["Kubelet 创建 Pod"] -->|"秒级仅下载 Bootstrap"| Mount["挂载 FUSE / EROFS 虚拟文件系统"]
        Mount -->|"瞬间完成 Mount"| Running["容器立即进入 Running 状态"]

        App["容器应用 (如 Python import torch)"] -->|"缺页中断 (Page Fault) 读取文件"| Cache["本地 Nydus Daemon 块缓存"]
        Cache -->|"未命中，并发按需拉取特定 Chunk"| Blob
    end
```

> **图 2**：Nydus 把「看到完整文件树」与「拿到文件内容」拆成两个时刻：Bootstrap 到位即可挂载并启动，内容在首次读取时按块回源。

- **Bootstrap（元数据索引层）**：通常只有几百 KB 到几 MB，包含整个镜像文件系统的目录树、inode 节点、文件权限，以及每个文件对应的数据块哈希索引列表。
- **Data Blobs（数据切片层）**：大文件被切分为固定大小的 Chunk（常见配置为 1MB~4MB），经 SHA-256 内容寻址后上传至对象存储或 Registry；相同内容的 Chunk 天然全局去重。

### 2.1 缺页回源为什么比全量解压更接近按需分页

containerd 拉取 Nydus 镜像时只下载 Bootstrap，并把它挂成虚拟文件系统——用户态走 FUSE，内核态走只读的 EROFS。容器看到的是完整目录树，入口命令可以立即执行。进入 `Running` 的耗时由 Bootstrap 大小与镜像层数决定，通常在秒级。

真正的数据读取发生在应用首次访问文件时。Linux VFS 触发缺页，`nydusd` 拦截请求，只从远端取回被访问的 Chunk 并写入本地内存或磁盘缓存；后续读取命中缓存，不再回源。

这带来一个必须交代的边界：如果启动路径确实要顺序读完一个巨大文件，按需加载会退化为逐块回源，反而比一次性顺序下载更慢。收益依赖访问局部性，而不是无条件成立。

## §3 Dragonfly 把中心单点分发改写成节点间流水线交换

按需加载解决了单节点的启动等待，却没有解决聚合带宽。当成百上千节点同时回源同一批 Chunk，Registry 仍要承受「节点数 × 缺失块」的并发请求。

**Dragonfly** 负责在传输层构建去中心化的 P2P 分发拓扑。它由三个组件分工：

```mermaid
flowchart TD
    subgraph DragonflyP2P["Dragonfly P2P 树状流水线分发"]
        Reg["Image Registry / S3 Backend"] --> Super["Dragonfly Peer (Seed 根节点)"]

        Super -->|"Piece A (4MB)"| Peer1["Worker Node 1 (dfdaemon)"]
        Super -->|"Piece B (4MB)"| Peer2["Worker Node 2 (dfdaemon)"]

        Peer1 -->|"P2P 转发 Piece A"| Peer3["Worker Node 3 (dfdaemon)"]
        Peer2 -->|"P2P 转发 Piece B"| Peer1
        Peer3 -->|"P2P 转发 Piece A"| Peer4["Worker Node 4 (dfdaemon)"]
    end
```

> **图 3**：Dragonfly 用 Scheduler 维护的 Piece 索引，把「每个节点都向中心要全量」改写成「种子节点回源一次，其余节点就近交换」。

- **Manager**：集群控制面，管理多集群拓扑、调度策略、认证与动态带宽限速。
- **Scheduler**：维护所有 Peer 拥有的 Piece 索引表，根据机架、可用区与 RTT 探测值动态构建 P2P 有向无环图（DAG）传输树。
- **dfdaemon（Peer 节点代理）**：以 DaemonSet 部署在每个工作节点，拦截容器运行时的下载请求，把大文件切成细粒度 Piece（通常为 4MB），节点之间互为客户端与服务端并发交换。

### 3.1 背压与分片重试如何避免整文件回滚

在大规模分发中，两个机制决定了 P2P 拓扑能否稳定收敛：

- **动态背压调度**：如果节点 A 写入本地 NVMe 的速度较慢，Scheduler 会下调它在拓扑中的转发权重，避免一个慢节点阻塞整条流水线。
- **分片级重试**：如果某张网卡发生瞬时微突发丢包，只对受损的单个 Piece 发起重传，不回滚整个数十 GB 的文件。

两者共同守住一条不变式：单个 Piece 的失败只影响该 Piece，已经传输完成的数据不会作废。这也是 P2P 分发能在节点频繁抖动时仍然收敛的前提。

## §4 Nydus 与 Dragonfly 联合：按需读取叠加就近分发

两者组合时职责边界很清楚：Nydus 决定「什么时候需要哪一块数据」，Dragonfly 决定「这一块从哪里取最快」。前者压缩启动路径，后者压缩聚合带宽。

```mermaid
flowchart LR
    A["Pod 创建请求"] --> B["Containerd 仅拉取 Nydus Bootstrap (秒级)"]
    B --> C["容器状态变为 Running"]
    C --> D["模型权重开始读入显存 (Chunk Cache Miss)"]
    D --> E["Nydusd 请求本地 Dfdaemon P2P 代理"]
    E --> F["直接从同机架相邻 Pod 内存缓存拉取 (节点间带宽)"]
```

> **图 4**：Pod 启动只等待 Bootstrap；权重与算子库在首次访问时触发缺页，由 nydusd 经本地 dfdaemon 转为 P2P 请求。

### 4.1 收益的量级与测量口径

公开资料与社区实践中，Nydus 通常把「容器进入 Running」从分钟级压到秒级；Dragonfly 则把 Registry 出网流量从「节点数 × 镜像体积」压到接近一次种子拉取。这两类收益都依赖三个前提：镜像足够大、并发节点足够多、启动路径的读取具备局部性。

脱离这些前提，任何精确数字都不可迁移。因此下表只给量级与机制解释，不复制单机压测的具体值；真实收益需要在目标集群用自己的镜像与并发规模测量。

| 评测维度 | 传统 OCI | Nydus 单独使用 | Nydus + Dragonfly 联合 | 机制解释 |
| :--- | :--- | :--- | :--- | :--- |
| **容器进入 Running** | 分钟级，需全量下载与解压 | 秒级，仅拉取 Bootstrap | 秒级，且与镜像总量弱相关 | 元数据与数据解耦 |
| **模型权重就绪** | 分钟级，受全量解压限制 | 受单节点下行带宽约束 | 受节点间 P2P 带宽约束 | 数据获取路径不同 |
| **Registry 出网流量** | 节点数 × 镜像体积 | 仅按需 Chunk | 接近一次种子拉取 | P2P 复用已下载分片 |
| **弹性扩容稳定性** | 高并发下易超时失败 | 中心带宽压力下降 | 中心不再是单点瓶颈 | 分发拓扑去中心化 |
| **主要失效前提** | 镜像越大、并发越高越严重 | 访问局部性差时退化为逐块回源 | 依赖节点间网络可达与调度正确性 | 收益随前提变化 |

> **表 1**：Nydus 与 Dragonfly 的收益分别作用于启动延迟与聚合带宽两个维度，均为量级判断；脱离镜像体积、并发规模与访问局部性，具体数字不可迁移。

## §5 containerd 配置：把快照器与 P2P 代理的边界写进配置文件

生产落地只需要两处配置：让 containerd 使用 Nydus 快照器，并让 Nydus 的 Blob 请求经过本地 Dragonfly 代理。前者决定挂载方式，后者决定数据来源。

```toml
version = 2

[plugins."io.containerd.grpc.v1.cri".containerd]
  # 不变式：快照器必须是 nydus，否则镜像仍按 OCI 全量解压路径处理
  snapshotter = "nydus"
  # 容器默认运行时保持 runc；Nydus 只改变镜像挂载，不改变进程隔离
  default_runtime_name = "runc"

[plugins."io.containerd.snapshotter.v1.nydus"]
  # 快照数据与 OCI 层分开存放，便于独立清理与容量核算
  root = "/var/lib/containerd/io.containerd.snapshotter.v1.nydus"
  # 每个 Pod 使用独立 nydusd，故障隔离范围限制在单个 Pod
  daemon_mode = "dedicated"
  # 守护进程配置必须与下面的 nydusd-config 路径一致
  daemon_cfg = "/etc/nydus/nydusd-config.json"

[plugins."io.containerd.snapshotter.v1.nydus".daemon_config]
  # 不变式：Blob 请求必须转发到本地 Dragonfly 代理，否则 P2P 不生效
  proxy = "http://127.0.0.1:65001"
```

配套的 `/etc/nydus/nydusd-config.json` 负责缓存与超时降级。下面用 `jsonc` 注释形式说明几条不变式，写入实际文件时需去掉注释以保持合法 JSON：

```jsonc
{
  "device": {
    "backend": {
      "type": "registry",
      "config": {
        "scheme": "https",
        "host": "registry.example.com",
        "proxy": {
          // 不变式：P2P 代理不可用时必须回退直连 Registry，否则单点故障会阻断启动
          "url": "http://127.0.0.1:65001",
          "fallback": true
        }
      }
    },
    "cache": {
      "type": "blobcache",
      "config": {
        // 缓存目录需落在容量足够的本地盘上，否则缺页回源会频繁触发淘汰
        "work_dir": "/var/lib/nydus/cache"
      }
    }
  },
  "mode": "direct",
  // 开启摘要校验：P2P 节点来源不可信，必须按 Chunk 哈希验证完整性
  "digest_validate": true
}
```

`fallback` 与 `digest_validate` 是两个容易被忽略但决定故障行为的字段：前者保证 P2P 代理故障时仍有降级路径，后者保证从其他节点取回的数据块不会被静默采信。

## 总结与重点回溯

镜像分发的瓶颈从来不只是带宽数字，而是「必须全量消费」这一格式约束。Nydus 把元数据与数据解耦，消除的是启动路径上的串行等待；Dragonfly 把分发拓扑去中心化，消除的是并发扩容时的中心带宽单点。

两者都不是无条件收益。访问局部性差、节点间网络不可达，或镜像本身很小时，引入的复杂度可能高于节省的时间。判断是否需要这套组合，先看镜像体积、并发规模与读取模式这三个变量。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| OCI 格式的根因是不可寻址，而非压缩率 | 层为流式 `tar.gz`；能随机寻址的格式不适用此结论 | §1 | 图 1 |
| 元数据必须与数据块分离才能提前挂载 | Bootstrap 需足够小；元数据膨胀会抵消启动收益 | §2 | 图 2 |
| 按需加载依赖访问局部性 | 启动路径顺序读大文件时会退化为逐块回源 | §2.1 | 图 2 |
| P2P 分发把中心带宽与节点数解耦 | 节点间网络需可达；Scheduler 索引需保持正确 | §3 | 图 3 |
| 分片级重试保证单块失败不作废整体 | Piece 边界与校验需一致；跨 Piece 错误仍会扩散 | §3.1 | 图 3 |
| 代理回退与摘要校验是生产必需项 | P2P 代理不可用时依赖 `fallback`；节点来源不可信依赖 `digest_validate` | §5 | 代码块 |

## 参考资料

- CNCF Dragonfly: P2P Based Intelligent Image Distribution System: <https://d7y.io/>
- Dragonfly Nydus: Container Image Acceleration Service: <https://nydus.dev/>
- OCI Artifacts & Image Specification: <https://github.com/opencontainers/image-spec>
- 站内关联：[内嵌 SQLite 生产实践与 WAL 机制剖析](/writing/sqlite-wal-checkpoint)

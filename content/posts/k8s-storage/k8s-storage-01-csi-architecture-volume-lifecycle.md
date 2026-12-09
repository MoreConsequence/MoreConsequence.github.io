---
title: "CSI 架构、Sidecar 控制器矩阵与卷全生命周期状态机"
description: "云原生存储与 K8s 有状态集群实战第 1 篇：深度拆解 Kubernetes Container Storage Interface（CSI v1.x）的标准架构。剖析从 In-Tree 插件硬编码到 Out-of-Tree CSI 解耦的历史演进，解构 Identity、Controller 与 Node 三大 gRPC 服务契约，全景追踪一个 PersistentVolume 从动态供给（Provision）、云端附着（Attach）、全局格式化（NodeStage）到最终挂载（NodePublish）的严密状态机闭环。"
publishedAt: "2026-11-29"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "CSI"
  - "存储"
  - "存储卷"
  - "PV"
  - "PVC"
  - "有状态应用"
series: "云原生存储与 K8s 有状态集群实战"
featured: true
draft: false
---

# CSI 架构、Sidecar 控制器矩阵与卷全生命周期状态机

**TL;DR：** 早期 Kubernetes 把 AWS EBS、Ceph RBD 等存储代码硬编码进 `kube-controller-manager` 与 `kubelet`，厂商修一个 Bug 也要等核心发版。CSI 用 UNIX Domain Socket 上的标准 gRPC 把驱动拆成 Identity、Controller、Node 三组服务，再由官方 Sidecar 与 Kubelet 驱动卷从 Provision 到 NodePublish 的七步状态机。

## 前言

存储插件在 Kubernetes 里长期是个例外：它不是普通工作负载，而是控制面的一部分。只要厂商代码跑在 `kube-controller-manager` 或 `kubelet` 进程内，一次空指针就越过 API 边界，直接拖停整个集群的存储协调。

CSI 的解法不是把代码搬个家，而是先定义一份跨进程合同：驱动只暴露 Identity、Controller、Node 三组 gRPC 服务，创盘、附着、格式化与绑定分别由不同角色承担。本文沿着这份合同，追踪一个 PVC 如何变成容器内可见的文件系统。

> **核心命题卡**
> - **核心问题**：In-Tree 插件把存储厂商代码编进核心二进制，CSI 如何在不牺牲卷生命周期完整性的前提下，把驱动变成可独立发布的普通工作负载？
> - **核心判断**：CSI 的边界不在 API 名字，而在角色与故障域。Controller 管集群级卷实体与物理附着，Node 管单机文件系统与 Pod 绑定；Sidecar 把 API 监听、选主与重试从驱动中剥离，七步状态机把“卷可用”拆成全局 Stage 与 Pod 级 Publish。
> - **适用边界**：适用于实现 CSI v1.x 的块存储与文件存储驱动。`emptyDir` 等本地临时卷，以及不需要 Attach 的 NFS 类驱动可跳过部分阶段，但 Identity 与 Node 服务仍是最小合同。
> - **跳读索引**：In-Tree 失效点 → §1；三服务契约 → §2；Sidecar 矩阵 → §3；七步状态机 → §4；总结反查 → §末。

---

## §1 In-Tree 插件把厂商缺陷直接放大成控制面故障

在 CSI 于 Kubernetes 1.13 转入 GA 之前，存储驱动以 In-Tree 形式编译进核心二进制。插件不是独立进程，而是 `kube-controller-manager` 与 `kubelet` 内部的一组包；调用链共享内存、权限与崩溃域。

```mermaid
flowchart LR
    subgraph InTree["In-Tree 架构 (强耦合与高风险)"]
        KCM["kube-controller-manager"] -->|"内置几十种第三方存储代码"| AWS["AWS EBS 代码"]
        KCM --> Ceph["Ceph RBD 代码"]
        KCM --> Gluster["GlusterFS 代码"]
        KCM --> VMware["vSphere 代码"]
    end

    subgraph OutOfTree["Out-of-Tree CSI 架构 (标准化微服务)"]
        K8sCore["Kubernetes Core (Kubelet / KCM)"]
        Sidecars["Kubernetes 官方轻量 Sidecars"]
        Driver["存储厂商独立 Driver (DaemonSet / Deployment)"]
        
        K8sCore <--> Sidecars
        Sidecars ===|"标准 gRPC 接口 (UNIX Domain Socket)"| Driver
    end
```

> **图 1**：In-Tree 把多个厂商的存储代码装进同一个控制面进程，CSI 则把驱动降级为通过 UNIX Socket 通信的独立工作负载。

两种架构的差别不只在部署形态。左侧任何一个驱动的 panic、死循环或内存越界，都会让整个控制面副本退出；右侧驱动崩溃只影响自己的 Pod，Kubernetes 仍能重新拉起或切换副本。

| 失效维度 | In-Tree 的具体表现 | CSI 改变了什么 |
| --- | --- | --- |
| 故障隔离 | 厂商代码与核心控制面同进程，panic 或死循环直接拖停协调 | 驱动退化为独立 Pod，崩溃只影响自身副本 |
| 发布节奏 | 修一个厂商 Bug 要等 Kubernetes 季度发版，企业升级还会再滞后 | 驱动镜像可独立发布与回滚 |
| 权限边界 | 插件继承控制面权限，格式化与挂载操作缺少隔离 | Node 插件按 DaemonSet 运行，只拿本机所需特权 |
| 复用范围 | 驱动与 Kubernetes API 深度耦合，其他编排器无法复用 | UNIX Socket + gRPC 成为编排器无关合同 |

> **表 1**：In-Tree 的四类失效并非独立问题，它们都源自“厂商代码与控制面共享同一进程与发布周期”。

把四类问题放在一起看，In-Tree 的根本代价是故障域重叠：存储厂商的缺陷、Kubernetes 的发布节奏与集群的最高权限被绑在同一处。CSI 先切开进程边界，才可能进一步谈接口标准化。

---

## §2 三组 gRPC 服务按故障域切开集群级与节点级职责

CSI 驱动不是单一服务。Identity 回答“我是谁、支持什么”，Controller 处理跨节点的卷实体，Node 只处理本机文件系统。角色拆分的判据是故障域：跨节点操作必须能在任意控制面副本重试，本机操作必须落在卷实际附着的节点。

```mermaid
flowchart TD
    subgraph CSIServices["CSI 驱动三大核心 gRPC 服务"]
        Identity["1. Identity Service (身份认证)<br/>GetPluginInfo / GetPluginCapabilities / Probe"]
        Controller["2. Controller Service (中央控制面)<br/>CreateVolume / DeleteVolume / ControllerPublishVolume (Attach)"]
        Node["3. Node Service (工作节点宿主机执行)<br/>NodeStageVolume (Format/GlobalMount) / NodePublishVolume (BindMount)"]
    end
```

> **图 2**：三组服务把身份、集群级卷操作与本机挂载操作分开，任何一组崩溃都不会连带另外两组的状态机。

| 服务 | 典型部署 | 关键 RPC | 职责边界 |
| --- | --- | --- | --- |
| Identity | 随 Controller 或 Node 进程暴露 | `GetPluginInfo` / `GetPluginCapabilities` / `Probe` | 上报身份、能力与健康，不修改卷状态 |
| Controller | Deployment，多副本选主 | `CreateVolume` / `DeleteVolume` / `ControllerPublishVolume` / `ControllerUnpublishVolume` | 管理后端卷实体与节点间物理附着，不碰文件系统 |
| Node | DaemonSet，每节点特权 | `NodeStageVolume` / `NodePublishVolume` / `NodeUnstageVolume` / `NodeUnpublishVolume` | 只操作本机设备、挂载点与 Pod 绑定目录 |

> **表 2**：Controller 与 Node 的边界不是“云端与本地”，而是“卷实体与物理附着”对“文件系统与 Pod 绑定”。

### ControllerPublish 是物理附着，不是文件系统挂载

`ControllerPublishVolume` 在 Kubernetes 术语里对应 Attach：它把一块已经存在的卷附着到目标节点，例如云厂商把云盘连接到虚拟机。此时磁盘对节点可见，但还没有分区、文件系统或挂载点。

真正把裸设备变成目录的是 Node 服务。`NodeStageVolume` 由驱动检查文件系统，必要时执行 `mkfs`，再把设备挂到全局中间目录；`NodePublishVolume` 才用 bind mount 把该目录投射进 Pod 的沙箱。

### Stage 只做一次，Publish 按 Pod 重复

同一块卷可能被多个 Pod 共享，具体取决于驱动能力与访问模式。Stage 是节点级、卷级的一次性准备，Publish 是 Pod 级的多次绑定；把两者合并，就无法在不重复格式化的前提下支持多 Pod 复用。

这也解释了为什么 `NodeStageVolume` 必须先于 `NodePublishVolume`，而 `NodeUnpublishVolume` 必须早于 `NodeUnstageVolume`。顺序反过来，要么卸载仍在使用的挂载点，要么在仍有绑定时破坏全局目录。

```proto
// csi.proto（CSI spec v1.9.x）核心方法节选
service Controller {
  // 不变量：CreateVolume 只创建后端卷实体，不负责节点可达性
  rpc CreateVolume(CreateVolumeRequest) returns (CreateVolumeResponse);
  // 不变量：ControllerPublish 只做物理附着，不碰文件系统与挂载点
  rpc ControllerPublishVolume(ControllerPublishVolumeRequest) returns (ControllerPublishVolumeResponse);
}

service Node {
  // 不变量：NodeStage 对同一卷在单节点只执行一次全局准备
  rpc NodeStageVolume(NodeStageVolumeRequest) returns (NodeStageVolumeResponse);
  // 不变量：NodePublish 按 Pod 重复执行，只做绑定挂载
  rpc NodePublishVolume(NodePublishVolumeRequest) returns (NodePublishVolumeResponse);
}
```

> **代码 1**：Controller 只创建卷实体并完成物理附着，Node 只做本机全局准备与 Pod 级绑定；两组方法的顺序就是 Stage 与 Publish 的状态机。

能力矩阵决定哪些阶段可以跳过。`GetPluginCapabilities` 若未声明 `CONTROLLER_SERVICE`，调度器与 Sidecar 就不会期待 Attach；`NodeGetCapabilities` 若未声明 `STAGE_UNSTAGE_VOLUME`，Kubelet 会直接走 Publish。跳过阶段不是省略语义，而是驱动明确声明自己不需要这层准备。

---

## §3 Sidecar 矩阵把 API 监听、选主与重试从驱动中剥离

驱动只实现 CSI RPC，不直接 watch Kubernetes 对象。监听 PVC、VolumeAttachment、VolumeSnapshot 的是 SIG Storage 维护的 Sidecar；它们与厂商驱动共享同一个 Pod 与 UNIX Socket，把 Kubernetes 侧的协调逻辑变成可复用的公共代码。

```mermaid
flowchart LR
    subgraph ControllerPod["CSI Controller Deployment (管理面)"]
        P["csi-provisioner<br/>(监听 PVC 创建，调用 CreateVolume)"]
        A["csi-attacher<br/>(监听 VolumeAttachment，调用 ControllerPublish)"]
        R["csi-resizer<br/>(监听 PVC 扩容，调用 ControllerExpandVolume)"]
        S["csi-snapshotter<br/>(监听 VolumeSnapshot，调用 CreateSnapshot)"]
        DriverC["厂商 CSI 驱动 (Controller 模式)"]
        
        P & A & R & S ===|"UNIX Socket (/csi/csi.sock)"| DriverC
    end

    subgraph NodePod["CSI Node DaemonSet (节点面)"]
        Reg["node-driver-registrar<br/>(调用 kubelet plugin registration socket)"]
        DriverN["厂商 CSI 驱动 (Node 模式)"]
        
        Reg === DriverN
    end
```

> **图 3**：Sidecar 把 Kubernetes 对象监听、选主与重试留在公共代码里，厂商驱动只需实现被调用的 CSI RPC。

| Sidecar | 监听对象 | 调用的 CSI RPC | 失败时的责任边界 |
| --- | --- | --- | --- |
| `csi-provisioner` | Pending PVC 与 StorageClass | `CreateVolume` / `DeleteVolume` | 创建 PV 并完成绑定；驱动报错时按退避重试 |
| `csi-attacher` | `VolumeAttachment` | `ControllerPublishVolume` / `ControllerUnpublishVolume` | 确保卷在 Pod 调度节点物理可达 |
| `csi-resizer` | PVC 扩容请求 | `ControllerExpandVolume` / `NodeExpandVolume` | 只改容量，不负责文件系统在线扩容 |
| `csi-snapshotter` | `VolumeSnapshot` 与 `VolumeSnapshotContent` | `CreateSnapshot` / `DeleteSnapshot` | 快照对象生命周期与底层快照解耦 |
| `node-driver-registrar` | 节点启动事件 | 无，只注册 socket | 把驱动 socket 路径上报给 Kubelet |

> **表 3**：Sidecar 的职责是“把 Kubernetes 对象翻译成 CSI 调用”，不替驱动决定卷语义。

`node-driver-registrar` 是一个容易忽略的边界：它不调用任何卷操作 RPC，只通过 Kubelet 的 plugin registration socket 完成握手。没有这一步，Kubelet 不知道节点上存在哪个 CSI socket，后续 Stage 与 Publish 也无从发起。

Sidecar 还承担选主与幂等重试。`csi-provisioner` 与 `csi-attacher` 通常以多副本 Deployment 部署，通过 Lease 选主避免同一 PVC 被并发创盘；失败操作按指数退避重新入队，驱动只需保证同名请求幂等。

---

## §4 七步状态机用 Stage 与 Publish 两层挂载兑现全局复用与 Pod 隔离

一个 PVC 从提交到容器可读，跨过 API Server、调度器、两个控制面 Sidecar、Kubelet 与节点驱动。把它压成一条时序，可以看到每个阶段的输入输出，以及失败后由谁重试。

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户 / Deployment
    participant API as kube-apiserver
    participant Prov as csi-provisioner
    participant Sched as kube-scheduler
    participant Attach as csi-attacher
    participant Kubelet as 节点 Kubelet
    participant NodeDrv as CSI Node Driver

    User->>API: 1. 提交 PVC (请求 100Gi StorageClass)
    Prov->>API: 监听发现未满足的 PVC
    Prov->>API: 调用 CreateVolume 成功，创建 PV 对象并绑定
    User->>API: 2. 提交 Pod 挂载该 PVC
    Sched->>API: 3. 调度 Pod 选定目标节点 node-1
    Attach->>API: 4. 监听生成 VolumeAttachment，调用 ControllerPublishVolume (Attach)
    API-->>Kubelet: 5. 发现已调度的 Pod，检测 Volume 已 Attach 就绪
    Kubelet->>NodeDrv: 6. 调用 NodeStageVolume (格式化 ext4 并挂载到全局目录)
    Kubelet->>NodeDrv: 7. 调用 NodePublishVolume (Bind Mount 到 Pod 专属目录)
    Kubelet->>User: 8. 启动容器进程，应用正常读取 /data
```

> **图 4**：卷生命周期由供给、调度、附着、Stage 与 Publish 五个责任段组成，任何一段失败都停在明确的对象状态上，而不是静默重试。

时序里的七个卷生命周期步骤（编号 1–7）可以归为三类：控制面创盘与绑定、调度后的物理附着、节点上的格式化与挂载。编号 8 的容器启动不是卷操作，但它必须等 Publish 完成，否则应用会看到空目录。

### 七个阶段的责任与失败落点

1. **PVC 提交与动态供给**：对象进入 Pending，`csi-provisioner` 创盘并生成 PV 完成绑定。
2. **Pod 提交**：引用 PVC 的 Pod 出现，触发调度路径。
3. **调度选定节点**：调度器输出 `selected-node`，延迟绑定由此确定拓扑。
4. **物理附着**：`csi-attacher` 调 `ControllerPublishVolume`，卷对节点可见。
5. **附着就绪检查**：Kubelet 确认 `VolumeAttachment` 完成，进入挂载流程。
6. **NodeStage**：格式化并挂到全局目录，节点级只做一次。
7. **NodePublish**：bind mount 到 Pod 目录，容器随后启动。

这七步的共同点是每步都留下可查询的对象状态：PVC 的 annotation、`VolumeAttachment` 的 `.status.attached`、Kubelet 的 volume manager 状态。排障时先定位卡在哪一步，比盲查驱动日志更快。

---

## 总结与重点回溯

CSI 的价值不是把存储接口换成 gRPC，而是把存储厂商的故障域从 Kubernetes 控制面里切出去。Identity 解决“驱动是谁”，Controller 解决“卷实体在哪”，Node 解决“本机怎么挂”，Sidecar 解决“谁来监听 Kubernetes 对象”，四层合起来才让驱动可以独立发布。

这套分工也留下一个未闭合的约束：Controller 创盘时仍不知道 Pod 会落在哪个可用区。单 AZ 集群里这不是问题；多 AZ 下，Immediate 绑定会把供给与调度拆成两次独立决策，下一篇要解的就是这条顺序。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 代码 |
| --- | --- | --- | --- |
| 存储驱动必须退出核心二进制 | In-Tree 让厂商代码与控制面共享崩溃域与发布周期；独立进程是隔离前提 | §1 | 图 1、表 1 |
| Controller 与 Node 按故障域分工 | 跨节点卷实体与物理附着归 Controller；本机文件系统与 Pod 绑定归 Node | §2 | 图 2、表 2、代码 1 |
| Stage 一次、Publish 多次 | 仅当同一卷可能被多个 Pod 共享时成立；RWO 仍受访问模式约束 | §2、§4 | 表 2、图 4 |
| Sidecar 承担 Kubernetes 对象协调 | 驱动只实现 CSI RPC；`node-driver-registrar` 负责把 socket 注册给 Kubelet | §3 | 图 3、表 3 |
| 七步状态机每步留下可查询状态 | 卡点定位依赖 PVC annotation、VolumeAttachment 与 Kubelet 状态 | §4 | 图 4 |
| 创盘顺序在多 AZ 下必须反转 | Immediate 在算力与存储错位时产生孤立卷；延迟绑定见下一篇 | §1、§末 | 图 1、图 4 |

---

## 参考资料

- Container Storage Interface (CSI) Specification (v1.9.0): <https://github.com/container-storage-interface/spec>
- Kubernetes CSI Developer Documentation: <https://kubernetes-csi.github.io/docs/>
- Kubernetes Storage Classes and Volume Life Cycle: <https://kubernetes.io/docs/concepts/storage/storage-classes/>
- 站内关联：[内嵌 SQLite 生产实践与 WAL 机制剖析](/writing/sqlite-wal-checkpoint)

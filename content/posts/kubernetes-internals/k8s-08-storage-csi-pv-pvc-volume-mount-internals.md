---
title: "CSI 存储机制、Provisioning 与 Attach/Mount 卷生命周期"
description: "有状态应用在容器销毁与跨节点漂移时，底层数据如何做到永不丢失？深度拆解 Kubernetes 持久化存储三大抽象（PV、PVC、StorageClass）与声明式绑定状态机；剖析 CSI（Container Storage Interface）标准化规范中 ControllerPlugin 与 NodePlugin 的解耦架构；深入 Linux 内核推导存储卷挂载物理四部曲：Provision 动态开辟、Attach 块设备挂载、Format & Mount 宿主机全局暂存、以及 Bind-Mount 穿透进入容器 Mount Namespace 的物理链路。"
publishedAt: "2026-06-19"
updatedAt: "2026-12-06"
tags: ["Kubernetes", "CSI", "存储编排", "PV", "PVC", "StorageClass", "Bind-Mount", "StatefulSet", "面试题", "系统设计"]
category: "系统架构设计与资深实战"
draft: false
featured: false
series: "Kubernetes 架构内核与生产实战"
---

## 前言

容器的读写层随容器删除一起消失，这是设计前提，不是 bug。但有状态应用要求节点宕机、Pod 漂移到新机器后，数据仍然分毫不差地跟过来。本地目录挂载做不到这一点：新节点上的同名目录是空的。

Kubernetes 的解法是把“要什么存储”“由谁生产”“生产出什么资产”拆成三层，再用 CSI 把云厂商的创建、附着、格式化与挂载拆到控制面和节点面。本文沿三权分立、CSI 分工、挂载四部曲与 StatefulSet 绑定四条链路，说明数据在每一步由谁负责。

> **核心命题卡**
> - **核心问题**：Pod 跨节点故障漂移时，底层块存储如何被精准重新挂载且数据分毫不差；一块云盘从云端开辟到容器内进程可读写，物理上必须跨越哪几个阶段。
> - **核心机制**：StorageClass / PVC / PV 三权分立的声明式绑定状态机，叠加 CSI Controller（Provision、Attach）与 CSI Node（Format、Mount、Bind-Mount）的解耦分工，构成 Provision $\to$ Attach $\to$ Format & Mount $\to$ Bind-Mount 四部曲。
> - **适用边界**：以块存储（典型 RWO）为主线；NFS、CephFS 等 RWX 共享文件系统与本地盘不遵循同一拓扑约束，四部曲中的 Attach 阶段对其并不成立。
> - **关键证据**：CSI Spec v1.5.0 的 gRPC 接口语义、`mount(2)` / `mount(8)` 的 `--bind` 定义，以及 Kubelet 全局暂存目录与 `mountPropagation: Bidirectional` 对应的内核挂载传播行为。

**TL;DR：** 容器天然具备“易失性（Ephemeral）”：容器内的只读镜像层之上仅叠加了一层薄薄的读写层（Copy-on-Write），一旦容器被删除，其本地产生的脏数据将随之灰飞烟灭。对于 MySQL、PostgreSQL、Kafka、Elasticsearch 等有状态核心资产，Kubernetes 必须保证**即便 Pod 在物理宿主机之间随意漂移，底层存储块也必须精准跟随迁移且数据分毫不差**。为了实现这一目标，Kubernetes 构建了 **PV（持久卷）、PVC（持久卷声明）与 StorageClass（存储类）** 三权分立的存储抽象模型；并联合行业制定了 **CSI（Container Storage Interface）规范**，彻底将专有存储驱动移出 Kubernetes 核心代码仓库。数据卷从无到有挂进容器的物理过程，严格遵循清晰的 **“挂载四部曲”：Provision 动态云端分配 $\to$ Attach 块设备挂靠物理机 $\to$ Format & Mount 宿主机格式化与全局暂存 $\to$ Bind-Mount 借由 Linux Mount 命名空间透传进容器内部**。

---

## §1 本地目录挂载在节点漂移后必然变成空目录

```text
# 不变量：三个问题分别指向漂移后的数据归属、抽象职责与内核挂载步骤。
核心架构挑战：
  "如果运行 MySQL 的节点硬件损坏宕机了，Kubernetes 把 Pod 漂移到另一台机器，底层数据是如何做到分毫不差的？
   PV、PVC 和 StorageClass 到底是什么关系？
   一块云盘从在云厂商开辟出来，到最终能被容器内的业务进程读写，底层经历了哪些物理步骤？Linux 内核是如何做到的？"
```

### 1.1 初级候选人的典型翻车点

在考察容器持久化存储时，初级候选人常暴露以下技术短板：
- **混淆本地目录挂载与集群持久化存储**：误以为生产上的持久化就是 `docker run -v` 挂载宿主机目录，完全没有意识到节点宕机漂移后，新节点的本地目录是空目录的致命破绽；
- **分不清 PV 与 PVC 的职责边界**：只知道“申请存储用 PVC”，但说不清底层是如何通过指针进行双向绑定的，更不知道 StorageClass 充当的动态存储工厂角色；
- **答不全存储挂载的物理全链路**：以为 Kubelet 直接把远程云盘“塞给”容器，根本不知道操作系统的真实链路分工（云平台 Attach 挂靠 $\to$ 操作系统 mkfs 格式化与 mount $\to$ Linux 命名空间 Bind-Mount）；
- **对生产可用区割裂与存储死锁毫无防御概念**：不知道默认配置的 StorageClass 在多可用区集群下会导致 PVC 与 Pod 调度到不同可用区导致永久挂死，也不知道 RWO 块存储在跨节点漂移时因旧节点未 Detach 导致的 Multi-Attach 锁死。

### 1.2 资深工程师的破局切入点

资深云原生存储架构师面对这一系列追问，会以**“存储计算解耦与内核级挂载流水线”**为主线严密展开：
1. **推导存储三权分立**：StorageClass（运维定义工艺规范） $\to$ PVC（开发提交需求提货单） $\to$ PV（集群物理资产实体），结合 StatefulSet 的 `volumeClaimTemplates` 阐明有状态 Pod 永久锁定唯一存储的漂移自愈机制；
2. **解密 CSI（Container Storage Interface）Out-of-Tree 解耦规范**：
   - 控制面组件（CSI Controller Plugin）：调用云 API 负责远端 Provision 与 Attach；
   - 节点级组件（CSI Node Plugin）：在宿主机负责本地 Format、Mount 与 Bind-Mount；
3. **推导挂载物理四部曲的底层系统调用**：
   - Step 1: **Provision**（云厂商创建块存储卷）；
   - Step 2: **Attach**（将云盘作为裸块设备附着到宿主机 `/dev/vdb`）；
   - Step 3: **Format & Mount**（检测文件系统、执行 `mkfs.ext4` 并挂载至全局目录 `/var/lib/kubelet/plugins/...`）；
   - Step 4: **Bind-Mount**（通过 Linux `mount --bind` 将全局目录透传映射至容器自身的 Mount Namespace）；
4. **输出高可用落地守则**：强调 `volumeBindingMode: WaitForFirstConsumer` 彻底化解可用区错位，以及 `reclaimPolicy: Retain` 构筑数据防误删最后防线。

### 1.3 为什么有状态应用不能只靠普通容器挂载？

在单机 Docker 时代，持久化数据通常依靠本地目录挂载：`docker run -v /data/mysql:/var/lib/mysql mysql`。
这种方式在多节点集群中面临致命破绽：
1. **强耦合本地宿主机硬件**：数据存储在 `Node-1` 的本地磁盘 `/data/mysql`。当 `Node-1` 发生硬件故障宕机，调度器将 Pod 重新拉起到 `Node-2` 时，`Node-2` 的 `/data/mysql` 目录完全是空的，数据库瞬间报废；
2. **缺乏存储资源的声明式抽象**：研发在写部署脚本时，必须知道每台物理机到底挂了哪块硬盘、磁盘阵列叫什么路径，破坏了环境一致性；
3. **并发读写竞争无防护**：多个 Pod 同时挂载同一个非共享文件系统时，缺乏统一的状态机防止数据脏写损坏。

---

## §2 三权分立把存储需求、模板与资产分开

为了让开发人员无需关心底层存储硬件、让集群运维人员无需手工逐个切分硬盘，Kubernetes 建立了分层的三权分立模型：

```mermaid
%% 不变量：PVC 只声明需求，PV 才代表真实资产；绑定是双向指针，不是复制。
flowchart LR
    subgraph AdminRole["集群管理员 (Cluster Admin)"]
        SC["StorageClass (存储类模板: e.g. alicloud-disk-ssd / aws-ebs-gp3)<br/>定义底层存储驱动类型、IOPS、计费类型与动态回收策略"]
    end

    subgraph DevRole["业务研发人员 (App Developer)"]
        PVC["PersistentVolumeClaim (PVC 存储声明)<br/>仅声明业务需求: 需要 100Gi、访问模式 ReadWriteOnce"]
    end

    subgraph ControllerPlane["CSI 控制器集群 (csi-provisioner)"]
        DynamicProvision["动态 Provision 调和循环:<br/>监听未绑定的 PVC，匹配 StorageClass，自动调用云 API 开辟云盘"]
        PV[("PersistentVolume (PV 持久卷实体)<br/>代表真实的物理块存储资产")]
    end

    SC -. 模板引用 .-> PVC
    PVC <== "声明式双向绑定 (Spec.VolumeName <-> Spec.ClaimRef)" ==> PV
    DynamicProvision -->|"自动生产"| PV
```

> **图 1**：StorageClass 提供模板，PVC 只声明需求，CSI 控制器据此生成 PV 并完成双向绑定。

### 2.1 三大核心抽象的分工
- **StorageClass（存储类）**：运维人员定义的“存储工厂流水线”。它指定了由哪个 CSI 插件（`provisioner`）去制造存储、传入哪些云盘参数（如 SSD、加密密钥、快照策略）；
- **PVC（持久卷声明）**：开发人员开出的“存储提货单”。业务只需在 YAML 中声明：“我需要一块 100Gi 的存储，要求独占读写（ReadWriteOnce）”，完全不关心它背后是 AWS EBS、Ceph RBD 还是 NetApp NAS；
- **PV（持久卷）**：集群中真实分配出来的“存储现货”。包含具体的云盘 VolumeID、容量大小与状态。

### 2.2 存储卷访问模式（Access Modes）与生命周期状态机
- **`ReadWriteOnce` (RWO)**：卷只能被**单一节点**以读写方式挂载（典型的块存储如 AWS EBS、阿里云 ESSD，无法被两台物理机同时挂载，否则文件系统元数据必然损坏）；
- **`ReadOnlyMany` (ROX)**：卷可以被多个节点以只读方式共享挂载；
- **`ReadWriteMany` (RWX)**：卷可以被**多个节点**同时以读写方式挂载（典型的共享分布式文件系统如 NFS、CephFS、GlusterFS）。

```mermaid
%% 不变量：Released 不等于已销毁；Retain 下 PV 保留数据，等待人工处理。
stateDiagram-v2
    [*] --> Pending: 1. 业务提交 PVC 声明 (等待动态 Provision 或匹配 PV)
    Pending --> Bound: 2. 双向指针绑定成功 (pvc.spec.volumeName <-> pv.spec.claimRef)
    Bound --> InUse: 3. Pod 调度至 Node，成功执行 Attach 与 Mount
    InUse --> Released: 4. 业务删除 PVC，PV 解除绑定

    state Released {
        [*] --> CheckPolicy
        CheckPolicy --> Retained: ReclaimPolicy == Retain (保留数据资产，待人工审计)
        CheckPolicy --> Deleted: ReclaimPolicy == Delete (CSI 调用云端物理销毁磁盘)
    }

    Released --> Failed: 回收处理异常 / 底层云接口报错
    Deleted --> [*]
    Retained --> [*]
```

> **图 2**：PVC 从 Pending 到 Bound、InUse、Released，回收策略决定 PV 是 Retain 还是 Delete。

---

## §3 CSI 把存储驱动拆成控制面插件与节点面插件

在早期的 Kubernetes 中，所有的存储驱动代码（如 AWS EBS、GCE PD、Ceph）都写在官方代码仓库的 `pkg/volume/` 目录下（被称为 In-Tree 插件）。任何存储厂商修复一个 Bug，都必须伴随 Kubernetes 核心版本发版，维护灾难深重。

**CSI（Container Storage Interface）** 行业规范的落地，将存储插件彻底剥离出 K8s 核心二进制（Out-of-Tree）：

```mermaid
%% 不变量：控制面插件不得直接操作节点文件系统；节点面插件不得调用云 API。
flowchart LR
    subgraph ControlPlane["Kubernetes 控制面 (Master / Deployment 运行)"]
        direction TB
        CSIController["CSI Controller 插件 (无状态 Pod)"]
        ExtProvisioner["csi-provisioner (官方 Sidecar: 监听 PVC，调 CreateVolume)"]
        ExtAttacher["csi-attacher (官方 Sidecar: 监听 VolumeAttachment，调 Attach)"]
        ExtResizer["csi-resizer (官方 Sidecar: 监听扩容，调 ExpandVolume)"]
        CSI_Driver_Ctl["厂商专有 CSI 驱动 (实现 gRPC 规范)"]

        ExtProvisioner <--> CSI_Driver_Ctl
        ExtAttacher <--> CSI_Driver_Ctl
        ExtResizer <--> CSI_Driver_Ctl
    end

    subgraph WorkerNode["工作节点 (Worker Node / DaemonSet 运行)"]
        direction TB
        KubeletVM["Kubelet VolumeManager (核心引擎)"]
        NodeReg["csi-node-driver-registrar (向 Kubelet 注册 Unix Socket)"]
        CSI_Driver_Node["厂商 CSI Node 驱动 (DaemonSet)"]

        KubeletVM <== "Unix Domain Socket (/var/lib/kubelet/plugins/...)" ==> CSI_Driver_Node
    end
```

> **图 3**：控制面 CSI 控制器通过 Sidecar 调云 API，节点面 CSI 驱动经 Unix Socket 接受 Kubelet 调用。

### 3.1 控制面：CSI Controller Plugin
通常以高可用 Deployment 运行在集群中。它利用官方提供的通用 Sidecar 容器监听 Kubernetes API 变动，并通过 gRPC 协议调用存储厂商编写的驱动服务：
- **`CreateVolume` / `DeleteVolume`**：向云厂商管控 API 发起 REST 调用，真实开辟或销毁一块云盘；
- **`ControllerPublishVolume` / `ControllerUnpublishVolume`**：向云厂商发送“挂载到物理机”指令（即 Attach 阶段）。

### 3.2 节点面：CSI Node Plugin
以 DaemonSet 形式运行在每一台工作节点上，直接暴露 Unix Domain Socket 给宿主机上的 `Kubelet VolumeManager`：
- **`NodeStageVolume`**：将物理机识别到的原始裸块设备（如 `/dev/vdb`）格式化并临时挂载到宿主机的一个全局暂存目录；
- **`NodePublishVolume`**：将宿主机全局暂存目录，通过 Linux Bind-Mount 挂载到目标 Pod 的专用运行目录下。

---

## §4 从云盘到容器要经过 Provision、Attach、Mount、Bind-Mount 四步

当一个声明了 PVC 的 Pod 被调度器选定分配到 `Node-A` 时，从云端存储块到容器内部看到文件的全链路，物理上必须严格跨越以下四大阶段：

```mermaid
%% 不变量：Attach 必须先于 Mount；同一块 RWO 卷不得同时附着到两个节点。
sequenceDiagram
    autonumber
    actor Dev as 业务提交带 PVC 的 Pod
    participant API as kube-apiserver
    participant Ctl as csi-controller (Sidecar)
    participant Cloud as 云厂商存储底盘 (EBS/云盘)
    participant Klet as Kubelet VolumeManager (Node A)
    participant NodeCSI as csi-node (Node A DaemonSet)
    participant Kernel as Linux 宿主机内核 (Node A)
    participant Runtime as 容器运行时 (containerd)

    Note over Dev,Cloud: 第一阶段: 动态开辟 (Provision)
    Ctl->>Cloud: 1. CreateVolume(size: 100Gi, type: ssd)
    Cloud-->>Ctl: 返回云盘 VolumeID: "vol-9823412"
    Ctl->>API: 2. 创建 PV 对象，绑定至 PVC

    Note over API,Cloud: 第二阶段: 附着挂靠 (Attach)
    Ctl->>Cloud: 3. ControllerPublishVolume: 将 vol-9823412 挂靠到 Node-A 物理机
    Cloud-->>Ctl: 附着成功
    Note over Kernel: 宿主机操作系统 PCI 总线检测到新块设备: /dev/vdb

    Note over Klet,Kernel: 第三阶段: 格式化与全局挂载 (Mount / Stage)
    Klet->>NodeCSI: 4. NodeStageVolume(device: /dev/vdb, dir: /var/lib/kubelet/plugins/.../globalmount)
    NodeCSI->>Kernel: blkid /dev/vdb (检查是否已格式化)
    NodeCSI->>Kernel: mkfs.ext4 /dev/vdb (首次挂载执行格式化)
    NodeCSI->>Kernel: mount /dev/vdb /var/lib/kubelet/plugins/.../globalmount

    Note over Klet,Runtime: 第四阶段: 容器命名空间透传 (Bind-Mount)
    Klet->>NodeCSI: 5. NodePublishVolume(stageDir, targetDir: /var/lib/kubelet/pods/<uuid>/volumes/...)
    NodeCSI->>Kernel: mount --bind <stageDir> <targetDir> (执行 Bind-Mount)
    Klet->>Runtime: 6. CRI CreateContainer (将 targetDir 挂入容器 Mount Namespace)
    Runtime-->>Dev: 7. Pod 容器内看到 /var/lib/mysql 正常读写!
```

> **图 4**：四部曲依次完成云盘创建、附着到节点、宿主机格式化挂载、Bind-Mount 进入容器。

### 4.1 第一步：Provision（动态制造）
如果对应 PV 尚不存在，`csi-provisioner` 监听到 PVC 进入 `Pending` 状态，调用 CSI 接口 `CreateVolume`。云底层 SAN 存储阵列或公有云存储引擎原子划分出 100Gi 扇区空间，并赋予全局唯一的存储 ID。

### 4.2 第二步：Attach（块设备挂靠）
调度器确定了 Pod 运行在 `Node-A` 后，`csi-attacher` 监听到调度结果，向云平台存储控制器发送 `ControllerPublishVolume` 指令。
云平台底层的 Hypervisor 接收到指令后，将虚拟磁盘映射到 `Node-A` 虚拟机的虚拟 PCI 接口上。
此时，登录 `Node-A` 运行 `lsblk`，即可看到宿主机内核多出了一块裸设备盘：`/dev/vdb` 或 `/dev/nvme1n1`。**注意：此时磁盘还没有文件系统，也没有挂载到任何目录。**

### 4.3 第三步：Format & Mount（格式化与全局挂载）
宿主机上的 Kubelet VolumeManager 被触发，调用本机 CSI 插件的 `NodeStageVolume`：
1. 运行 `blkid /dev/vdb` 探查磁盘头部签名；
2. 若为空白盘，立即在宿主机上执行 `mkfs.ext4 -F /dev/vdb` 写入 Superblock、Inode 表和日志区；
3. 执行 Linux 挂载系统调用 `mount("/dev/vdb", "/var/lib/kubelet/plugins/kubernetes.io/csi/.../globalmount", "ext4", ...)`。
这一步被称为“全局挂载”，确保无论该节点上有几个 Pod 共享该卷，设备只被物理挂载一次。

### 4.4 第四步：Bind-Mount（穿透进入容器命名空间）
这是将存储送入容器的终极关键动作！
在 Linux 中，容器拥有自己独立的 Mount Namespace。Kubelet 调用 `NodePublishVolume`，执行 Linux **绑定挂载（Bind Mount）**：
```bash
# 不变量：source 必须已被 NodeStageVolume 挂载为真实文件系统，否则 Bind-Mount 出来的只是空目录
# 将全局挂载点绑定到 Pod 专属目录，供容器运行时映射进 Mount Namespace
mount --bind /var/lib/kubelet/plugins/.../globalmount /var/lib/kubelet/pods/<pod-uuid>/volumes/kubernetes.io~csi/pvc-data/mount
# 不变量：Bind-Mount 不复制任何数据，源与目标共享同一文件系统与 inode，写入对两端同时可见
```
紧接着，容器运行时（containerd）在创建业务容器时，将该目录作为挂载源，通过 OCI 规范直接映射进业务容器的根目录挂载树（如容器内的 `/var/lib/mysql`）。业务应用在容器内部对该目录的所有 `write(2)` 系统调用，直接绕过容器层，直达底层块存储阵列！

### 4.5 深度解密 `mountPropagation: Bidirectional`：双向挂载传播物理机制

很多平台研发在编写 CSI DaemonSet 部署清单时，会看到这样一段配置：
```yaml
volumeMounts:
- name: mountpoint-dir
  mountPath: /var/lib/kubelet/pods
  # 不变量：挂载点目录必须与 Kubelet 使用的 pods 目录同源，否则传播回宿主机的挂载落在错误路径
  # 不变量：只有 Bidirectional（MS_SHARED）才能让容器内 mount(2) 反射回宿主机命名空间
  mountPropagation: Bidirectional # 核心关键!
```

**为什么 CSI 节点插件必须声明 `Bidirectional`（双向挂载传播）？**
在 Linux 内核 Mount Namespace 体系中：
- 默认情况下，容器的挂载传播属性是 `private`（私有）或 `rslave`（从属）；
- 当 CSI Node 插件（它本身运行在容器中）执行 `mount(2)` 将磁盘挂载到 `/var/lib/kubelet/pods/...` 时，**如果处于默认的单向隔离模式，这个挂载点仅仅对 CSI 容器自己可见，宿主机以及其他 Pod 根本看不见这个目录！**
- 声明 `Bidirectional` 使得容器内部与宿主机的挂载点成为 **`MS_SHARED`（对等共享对）**：CSI 容器在内部执行的任何 `mount` 操作，内核都会**双向穿透反射回宿主机根命名空间**，进而使得 Kubelet 与最终的业务容器能够感知并访问真实的块设备！

```mermaid
%% 不变量：Bind-Mount 不复制数据；源与目标共享同一文件系统与 inode。
flowchart LR
    subgraph HostMount["宿主机挂载命名空间 (Host MountNS)"]
        HostDir["/var/lib/kubelet/pods/..."]
    end

    subgraph CSIPod["CSI 驱动容器 (DaemonSet Pod)"]
        CSIMount["执行 mount(dev, /var/lib/kubelet/pods/...)"]
    end

    subgraph AppPod["业务 Pod 容器 (MySQL)"]
        AppDir["/var/lib/mysql"]
    end

    CSIMount <== "mountPropagation: Bidirectional<br/>(MS_SHARED 内核双向穿透传播)" ==> HostDir
    HostDir ==>|"Bind-Mount 映射"| AppDir
```

> **图 5**：Bidirectional 让 CSI 容器内的 mount 反射回宿主机命名空间，再由 Bind-Mount 进入业务容器。

---

## §5 StatefulSet 用编号 PVC 把存储绑定到固定副本

为什么生产环境部署分布式有状态集群（如 Redis 集群、MySQL 主从），必须使用 **StatefulSet** 而不能使用 Deployment？

```mermaid
%% 不变量：Pod 重建后必须复用同名 PVC；不得为同一副本新建存储。
flowchart LR
    subgraph StatefulSetSpec["StatefulSet (Name: redis-cluster, Replicas: 3)"]
        VCT["volumeClaimTemplates: 声明名字为 data 的存储模板"]
    end

    subgraph PVCChain["自动生成的有序 PVC (永不随 Pod 销毁而删除)"]
        PVC0["data-redis-cluster-0 (绑定 PV-001)"]
        PVC1["data-redis-cluster-1 (绑定 PV-002)"]
        PVC2["data-redis-cluster-2 (绑定 PV-003)"]
    end

    subgraph PodChain["有序稳定网络标识的 Pod"]
        Pod0["redis-cluster-0"]
        Pod1["redis-cluster-1"]
        Pod2["redis-cluster-2"]
    end

    VCT --> PVC0 & PVC1 & PVC2
    Pod0 <== 专有绑定 ==> PVC0
    Pod1 <== 专有绑定 ==> PVC1
    Pod2 <== 专有绑定 ==> PVC2
```

> **图 6**：StatefulSet 的 volumeClaimTemplates 为每个副本生成独立 PVC，Pod 重建后仍绑定同一块存储。

### 5.1 `volumeClaimTemplates` 的专属绑定
在 Deployment 中，所有副本共享同一个 PVC 声明，导致多个 Pod 争抢挂载同一个块存储造成挂载冲突。
而在 StatefulSet 中：
- `volumeClaimTemplates` 会为每一个 Pod 副本生成一个以编号结尾的唯一专属 PVC：`data-redis-cluster-0`、`data-redis-cluster-1`；
- 每个 PVC 独立绑定一块专属的底层云盘。

### 5.2 故障漂移时的存储持久锁定
假设运行在 `Node-1` 上的 `redis-cluster-1` 遭遇物理机宕机：
1. StatefulSet 控制器感知后，在健康的 `Node-3` 上重新拉起一个同名 Pod `redis-cluster-1`；
2. **Kubelet 会精准重新寻找名为 `data-redis-cluster-1` 的历史专属 PVC**；
3. CSI 控制器先在故障的 `Node-1` 上执行 `Detach`，随后将该历史云盘重新 `Attach` 到 `Node-3`；
4. 新拉起的 Pod 挂载上旧磁盘，读取已有的 RDB/AOF 数据文件，毫秒级恢复业务状态，**真正做到了存储与计算分离的无损漂移！**

---

## §6 工程落地先封住不可逆操作

### 6.1 生产级架构关键避坑守则

1. **可用区错位规避：必须配置 `WaitForFirstConsumer`**：默认 StorageClass 的 `volumeBindingMode: Immediate` 会在 PVC 创建瞬间就在随机可用区买盘。必须配置为 `WaitForFirstConsumer`，让买盘动作延迟到调度器选定 Node 之后，确保磁盘与 Pod 严格同属一个可用区；
2. **生产环境存储回收策略严禁设为 `Delete`**：生产环境核心数据库的 StorageClass 必须指定 `reclaimPolicy: Retain`。若误删 PVC，PV 只会标记为 `Released`，不会连带在云厂商处销毁物理磁盘；
3. **块存储 Multi-Attach 锁死防范**：当旧节点网络断联但并未真正关机时，旧节点可能仍持有块设备的 Attach 锁，导致新节点无法 Attach 挂载。需通过合理配置污点容忍度与云厂商强制 Detach 策略进行止血；
4. **澄清 Bind-Mount 的内核本质**：Bind-Mount 不涉及任何数据拷贝，它只是让同一个文件系统 dentry 目录项在两个不同的 Mount Namespace 挂载树中同时出现。

## 总结与重点回溯

回到开头的问题：Pod 跨节点漂移后，数据为什么还在？因为数据从一开始就不在容器里，而在云盘或共享存储上。PVC 记录“这个副本要哪块存储”，PV 记录“这块存储真实存在”，StatefulSet 让重建后的同名 Pod 继续认领同一个 PVC；CSI 则负责把这块远端资产附着到新节点，再挂进容器。

这条链路的每一步都有硬边界：PVC 不创建资产，PV 不自动等于已销毁，Attach 必须先于 Mount，RWO 卷不能同时附着到两个节点，Bind-Mount 不复制数据。排障时先判断问题落在需求绑定、云端资产、节点挂载还是容器命名空间，再决定查哪一层。

```mermaid
%% 不变量：回顾图只收敛结论，不引入新机制
mindmap
  root((Kubernetes 持久化存储与 CSI))
    三层抽象
      StorageClass 模板
      PVC 需求声明
      PV 真实资产
    CSI 分工
      Controller 调云 API
      Node 管本地挂载
      Out-of-Tree 解耦
    挂载四部曲
      Provision 创建
      Attach 附着
      Format & Mount
      Bind-Mount
    StatefulSet
      编号 PVC 专属绑定
      漂移后复用旧盘
```

> **图 7**：持久化存储与 CSI 判据回顾。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 本地目录挂载无法承受节点漂移 | 数据只存在于原节点本地磁盘 | §1 | 图 1 |
| PVC 声明需求，PV 才是真实资产 | 绑定是双向指针；删除 PVC 不必然销毁 PV | §2 | 图 1、图 2 |
| CSI 控制面与节点面职责分离 | 控制面调云 API，节点面只做本地挂载 | §3 | 图 3 |
| 挂载必须按 Provision、Attach、Mount、Bind-Mount 顺序执行 | 同一 RWO 卷不能同时附着到两个节点 | §4 | 图 4 |
| Bind-Mount 不复制数据，只共享 inode | 源目录必须已是真实挂载点 | §4 | 图 4、图 5 |
| StatefulSet 用同名 PVC 锁定副本存储 | Pod 重建不得新建 PVC | §5 | 图 6 |

> **表 1**：六条判据把持久化存储拆成需求绑定、云端资产、节点挂载与容器命名空间四层约束。

## 参考资料与权威规范

1. **Container Storage Interface (CSI) 官方规范**: *CSI Spec v1.5.0* (github.com/container-storage-interface/spec).
2. **Kubernetes CSI Documentation**: *Kubernetes CSI Developer Documentation & Sidecar Containers* (kubernetes-csi.github.io/docs/).
3. **Linux Manual Pages**: `mount(2)`, `mount(8)` (--bind semantics), `blkid(8)`.
4. **Kubernetes Official Documentation**: *Persistent Volumes, Storage Classes, and StatefulSets* (kubernetes.io/docs/concepts/storage/).
5. **Storage Architecture in Cloud-Native Systems**: *Design patterns for persistent storage in distributed orchestrators* (ACM SIGOPS, 2020).

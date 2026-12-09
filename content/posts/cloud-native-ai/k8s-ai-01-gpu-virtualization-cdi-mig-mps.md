---
title: "MIG 物理切分、MPS 多进程共享与 Time-Slicing 调度权衡"
description: "云原生 AI 算力与大规模大模型调度架构第 1 篇：深度拆解 Kubernetes 中 GPU 容器化挂载的演进史，从旧版 OCI Hook 注入黑盒到 Container Device Interface（CDI）统一设备规范，全景对比 Time-Slicing、MPS 多进程服务与 MIG 硬件物理切分的底层隔离、上下文切换损耗与显存安全边界。"
publishedAt: "2026-11-17"
updatedAt: '2026-12-07'
tags:
  - "Kubernetes"
  - "GPU"
  - "MIG"
  - "MPS"
  - "CDI"
  - "AI算力"
  - "容器底层"
series: "云原生 AI 与 K8s 大模型调度内核"
featured: true
draft: false
---

**TL;DR：** Kubernetes 管理 GPU 早已告别「单 Pod 独占整卡」。大模型微调、小模型推理与 Embedding 对算力需求差异巨大，设备挂载也从 NVIDIA Container Toolkit 的 Hook 黑盒演进到 CDI 声明式契约。本文从 SM、Crossbar 与显存控制器出发，横向对比 Time-Slicing、MPS 与 MIG 的隔离等级、上下文切换代价与故障爆炸半径，并给出生产决策矩阵。

## 前言

在 Kubernetes 里挂载一张 GPU，表面只是声明 `nvidia.com/gpu: 1`；但同一张物理卡要同时服务微调、推理与 Embedding 三类负载时，真正的矛盾立刻浮现：显存、SM 与故障域都是不可无限细分的稀缺资源。

Time-Slicing、MPS 与 MIG 并非简单的「新旧替代」，而是沿隔离强度递增的三条路线。再加上设备挂载本身正从 Hook 黑盒走向 CDI，选型必须同时回答隔离强度、性能代价与运维复杂度三个问题。

> **核心命题卡**
> - **核心问题**：如何在 Kubernetes 中把一张物理 GPU 安全地切分给异构负载，同时控制隔离强度、上下文切换代价与故障爆炸半径？
> - **核心判断**：MIG 提供硅片级故障隔离但牺牲调度弹性；MPS 以共享上下文换并发吞吐却扩大故障域；Time-Slicing 最通用但无显存硬隔离。设备侧 CDI 把动态 Hook 固化为声明式契约，是承载上述策略的前提。
> - **适用边界**：面向单机多租户 GPU 共享；跨节点作业的 All-or-Nothing 调度与死锁问题留给下一篇 Gang 调度专题。
> - **跳读索引**：设备挂载演进 → §1；Time-Slicing → §2；MPS → §3；MIG → §4；对比矩阵 → §5；生产清单 → §6；总结反查 → §末。

---

## §1 设备挂载从 Hook 黑盒走向 CDI，才让虚拟化策略有了确定性前提

在 Linux 原生世界中，容器本质是基于 Namespace、Cgroups 和 rootfs 构建的隔离进程视图。然而，GPU 设备（`/dev/nvidia*`、`/dev/nvidia-uvm`、`/dev/nvidia-modeset`）并非纯粹的字符设备节点，它们高度依赖宿主机内核驱动（`nvidia.ko`、`nvidia-uvm.ko`）与复杂的用户态驱动库（`libcuda.so`、`libnvidia-ml.so` 等）。

```mermaid
flowchart LR
    subgraph Legacy["传统挂载模式 (Hook 注入)"]
        A1["Kubelet Device Plugin"] -->|"环境变量 NVIDIA_VISIBLE_DEVICES"| B1["NVIDIA Container Runtime"]
        B1 -->|"libnvidia-container prestart hook"| C1["动态查找宿主机 .so 并强行 Bind Mount"]
    end

    subgraph CDI["现代标准模式 (CDI 规范)"]
        A2["Kubelet DRA / Device Plugin"] -->|"cdi.k8s.io/gpu=uuid"| B2["Containerd / CRI-O"]
        B2 -->|"解析 /etc/cdi/nvidia.json"| C2["精确映射 Device Nodes, Mounts, Hooks"]
    end
```

> **图 1**：设备挂载的分水岭在于「运行时动态 Hook」还是「插件预生成的静态 CDI 契约」，前者把版本兼容性押在了容器启动的瞬间。

### 1.1 Prestart Hook 动态注入为何把兼容性押在启动瞬间

在 CDI 规范诞生前，Kubernetes 调度 GPU 必须依赖 NVIDIA 提供的特定堆栈：
1. **环境变量约定**：Kubelet GPU Device Plugin 在发现节点 GPU 后，将特定设备 UUID 注入 Pod 的环境变量 `NVIDIA_VISIBLE_DEVICES=GPU-xxxx` 和 `NVIDIA_DRIVER_CAPABILITIES=compute,utility`；
2. **Runtime 劫持**：底层运行时（如 containerd）调用定制的 `nvidia-container-runtime`；
3. **Hook 盲注入**：`nvidia-container-runtime` 在 OCI 容器配置的 `prestart` 阶段执行 `nvidia-container-cli`，动态读取宿主机的驱动库路径，将几十个 `.so` 动态链接库和驱动设备节点强制以只读方式 bind mount 进容器的 rootfs 中。

这种模式在生产中引发了严重的**确定性与兼容性危机**：
- **容器镜像污染与运行时不可重现**：容器内部的应用运行时完全受制于宿主机注入的动态链接库版本，极易引发 CUDA Forward Compatibility 兼容性崩溃；
- **非 root 容器与安全沙箱断裂**：Hook 阶段以 root 权限强行修改容器 spec，直接破坏了 kata-containers、gVisor 等安全沙箱的隔离边界；
- **多设备联合难以抽象**：当同一 Pod 同时请求 GPU 与配套的 RoCE/InfiniBand RDMA 网卡时，各自的 Hook 工具互相冲突，缺乏统一的设备拓扑表达。

### 1.2 CDI 把动态 Hook 固化为可审计的静态设备契约

为解决第三方硬件与容器运行时耦合的乱象，由 CNCF 推动的 **CDI 规范**成为了 Kubernetes 1.28+ 和 containerd 1.7+ 的绝对事实标准。

CDI 的核心思想是**将设备描述从动态 Hook 行为转化为静态声明式契约**。设备插件在节点初始化时，于 `/etc/cdi/nvidia.json` 生成严格遵循 OCI 规范的设备描述文件：

```json
{
  // 不变量 1：cdiVersion 与 kind 决定运行时解析规则，必须与节点 CDI 实现匹配
  "cdiVersion": "0.5.0",
  "kind": "vendor.com/device",
  "devices": [
    {
      "name": "gpu0",
      "containerEdits": {
        // 不变量 2：设备节点必须显式列出，运行时不再动态探测 /dev/nvidia*
        "deviceNodes": [
          {"path": "/dev/nvidia0", "hostPath": "/dev/nvidia0", "permissions": "rw"},
          {"path": "/dev/nvidia-uvm", "hostPath": "/dev/nvidia-uvm", "permissions": "rw"},
          {"path": "/dev/nvidiactl", "hostPath": "/dev/nvidiactl", "permissions": "rw"}
        ],
        // 不变量 3：驱动库以只读 bind 固定版本，容器内不得再依赖宿主机动态注入
        "mounts": [
          {
            "hostPath": "/usr/lib/x86_64-linux-gnu/libcuda.so.550.54.14",
            "containerPath": "/usr/lib/x86_64-linux-gnu/libcuda.so.1",
            "options": ["ro", "bind"]
          }
        ],
        // 不变量 4：显式关闭容器内二次设备发现，避免与应用层设备选择冲突
        "env": [
          "NVIDIA_VISIBLE_DEVICES=none"
        ]
      }
    }
  ]
}
```

通过 CDI，CRI 运行时无需任何第三方 Hook 拦截器，直接按照标准规范将底层硬件映射入 OCI runtime-spec，消除了驱动版本漂移与运行时沙箱断裂问题。

---

## §2 Time-Slicing 以驱动层时分复用换取通用性，代价是显存无隔离与切换抖动

在不需要严格硬件隔离的场景下，**Time-Slicing** 是最轻量、普适性最高的共享方案。

```mermaid
flowchart LR
    subgraph TimeSlicing["Time-Slicing 时间分片调度"]
        W1["Pod A (CUDA Stream 1)"] -->|"分配 Time Slice 10ms"| Core["GPU Hardware Engine"]
        W2["Pod B (CUDA Stream 2)"] -->|"等待时间片切换 (Save/Restore State)"| Core
        Core -->|"共用全量 HBM 显存 (无硬限额)"| HBM["GPU High Bandwidth Memory"]
    end
```

> **图 2**：Time-Slicing 只做时间片轮转，不对显存设硬边界，因此隔离强度取决于驱动调度而非容器配额。

### 2.1 硬件调度器按时间片轮转 CUDA 上下文

Time-Slicing 本质上是在**驱动层（NVIDIA Kernel Driver）**实现的软多任务调度。
1. **虚拟副本抽象**：NVIDIA GPU Device Plugin 允许将一张物理 GPU 声明为 $N$ 个逻辑设备（例如配置 `replicas: 4`，使单张 H100 对 Kubernetes 上报 4 个 `nvidia.com/gpu` 资源）；
2. **轮转上下文切换（Round-Robin Context Switching）**：GPU 内部的硬件调度器（Hardware Work Distributor）按照驱动设定的时间片（通常默认在毫秒级）在不同的 CUDA 上下文之间进行轮转；
3. **状态保存与恢复**：当从 Pod A 切换到 Pod B 时，GPU 必须将 SM 上的寄存器堆状态（Register File）、共享内存（Shared Memory）和程序计数器写回显存，并加载 Pod B 的上下文。

### 2.2 无显存硬配额与上下文切换惩罚共同放大尾部延迟

Time-Slicing 在生产中最常被滥用，但也带来了两大灾难性问题：

1. **显存 OOM 连锁崩溃（No Memory Isolation）**：
   Time-Slicing **没有任何硬件或驱动级的显存硬配额**。如果 Pod A 申请了大部分显存，Pod B 突然突发申请显存，一旦物理显存耗尽，将触发 CUDA `out of memory` 错误，导致运行中的推理 Pod 随机崩溃。
2. **上下文切换惩罚（Context Switch Penalty）**：
   在密集计算下，GPU 上下文切换的耗时比 CPU 昂贵数个数量级（因为 SM 寄存器堆总量高达数百 KB 至数 MB）。当并发 Pod 数量增加时，GPU 利用率表面上接近饱和，但大量算力被浪费在硬件状态交换的流水线排空（Pipeline Drain）与重填上，导致端到端推理时延 P99 严重恶化。

---

## §3 MPS 将多进程收敛为单一 CUDA 上下文，以共享地址空间换取并发发射

针对 Time-Slicing 频繁切换上下文的损耗，NVIDIA 推出了 **CUDA MPS（多进程服务）**。

```mermaid
flowchart LR
    subgraph MPSArchitecture["CUDA MPS 体系架构"]
        P1["Client Pod A (CUDA App)"] -->|"IPC 共享内存"| Server["MPS Control Daemon / Server"]
        P2["Client Pod B (CUDA App)"] -->|"IPC 共享内存"| Server
        Server -->|"合并为单一 CUDA Context"| Driver["NVIDIA Driver"]
        Driver -->|"并行并发发射硬件队列"| GPU["GPU SMs & Memory"]
    end
```

> **图 3**：MPS 用共享 CUDA Context 把多进程的 Kernel 汇入同一发射队列，消除了上下文切换却合并了故障域。

### 3.1 共享上下文让不同 Pod 的 Kernel 同时落到不同 SM

MPS 的核心突破在于：**将多个独立容器/进程的 CUDA 任务，汇聚为单一底层 CUDA Context**。
- **MPS Control Daemon & Server**：在每个节点或 Pod 组内运行一个 MPS Control Daemon 和 MPS Server 进程；
- **共享上下文**：各个容器内的客户端应用程序通过 Unix Domain Socket 和共享内存与 MPS Server 通信；
- **并发发射（Concurrent Kernel Execution）**：由于共用同一个 GPU 上下文，GPU 硬件调度器可以将来自不同 Pod 的 Kernel 指令**同时发射到不同的 SM 上并行执行**，消除了时间分片切换的开销，并提升小 batch 推理与小模型训练的算力填充率。

### 3.2 Volta 之后的 MPS 提供显存与 SM 线程比例限额

自 Volta 架构起，MPS 提供了细粒度的**资源限制能力**，可通过环境变量注入容器：
- `CUDA_MPS_PINNED_DEVICE_MEM_LIMIT`：限制该客户端容器可分配的最大 GPU 显存（例如 `0=4G,1=8G`）；
- `CUDA_MPS_ACTIVE_THREAD_PERCENTAGE`：限制该客户端可占用的最大 SM 线程比例（例如 `50` 表示最多占用 50% 的 SM 算力）。

### 3.3 共享地址空间使单点非法访存扩散为整组租户崩溃

尽管 MPS 解决了性能与轻量显存限额问题，但它有一个在金融与多租户平台中无法容忍的阿喀琉斯之踵：**容错域泄露**。
- 由于所有共享 MPS 的容器在底层硬件上共享**同一个地址空间上下文**；
- 一旦 Pod A 发生非法的内存越界访问（Illegal Memory Access）或触发硬件级 CUDA 异常，**整个 MPS Server 会发生崩溃，进而导致挂载该 MPS Server 的所有其他租户 Pod 同时强制断开退出**。

---

## §4 MIG 在硅片层切分 GPC 与显存控制器，用物理隔离封死故障域

为了在硬件层面实现真正的多租户安全隔离，NVIDIA 在 Ampere（A100）、Hopper（H100/H800）和 Blackwell 架构中推出了 **MIG（多实例 GPU）**。

```mermaid
flowchart TD
    subgraph PhysicalGPU["物理 GPU 硬件 (如 A100 80GB SXM)"]
        direction LR
        subgraph GI1["GPU 实例 1 (MIG 3g.40gb)"]
            SM1["42 SMs (算力)"]
            DEC1["专用内存控制器 & Crossbar"]
            HBM1["40GB 物理独立显存"]
        end
        subgraph GI2["GPU 实例 2 (MIG 2g.20gb)"]
            SM2["28 SMs (算力)"]
            DEC2["专用内存控制器 & Crossbar"]
            HBM2["20GB 物理独立显存"]
        end
        subgraph GI3["GPU 实例 3 (MIG 1g.10gb)"]
            SM3["14 SMs (算力)"]
            DEC3["专用内存控制器 & Crossbar"]
            HBM3["10GB 物理独立显存"]
        end
    end
```

> **图 4**：MIG 的隔离来自 GPC 与内存控制器的物理独占，而非软件配额，故异常被限制在单个实例内。

### 4.1 GPC 与 Memory Slice 的物理独占构成 MIG 的隔离边界

MIG 绝非软件模拟，而是在**硅片物理电路层面**进行的解耦：
1. **GPU Processing Cluster（GPC）独立划分**：一张 A100 包含 8 个 GPC（其中一个用于冗余，7 个可用）。MIG 按照 GPC 为基本粒度切分，每个 GPC 包含固定数量的 SM、Tensor Core、纹理单元与 L1 缓存；
2. **显存控制器与 Crossbar 物理隔离**：显存不仅按容量被硬切分成片（Memory Slice），而且对应的**显存控制器、内存总线带宽以及二级缓存（L2 Cache）**均按切分比例严格物理独占；
3. **独立的中断与硬件故障域**：每个 MIG 实例拥有独立的 PCIe 虚拟功能（Virtual Function）、独立的容错隔离域。如果 Pod A 触发了严重的硬件级非法寻址或内核 Panic，硬件异常被完全限制在其实例内部，其他 MIG 实例的计算完全不受任何抖动或中断影响。

### 4.2 Single 策略消除碎片，Mixed 策略贴合负载却制造节点内碎片

在 Kubernetes 中配置 MIG 资源上报通常有两种拓扑模式：

```mermaid
flowchart LR
    subgraph SingleMode["Single 统一规格模式"]
        A["物理 A100"] -->|"切分为 7 个相同实例"| B["7x mig-1g.10gb"]
        B -->|"Kubelet 上报"| C["nvidia.com/mig-1g.10gb: 7"]
    end

    subgraph MixedMode["Mixed 混合规格模式"]
        D["物理 A100"] -->|"非对称物理切分"| E["1x mig-3g.40gb + 2x mig-2g.20gb"]
        E -->|"Kubelet 上报多种资源类型"| F["nvidia.com/mig-3g.40gb: 1<br/>nvidia.com/mig-2g.20gb: 2"]
    end
```

> **图 5**：Single 与 Mixed 的差别不在切分能力，而在碎片形态：前者消除节点内碎片，后者贴合负载但难以重组。

- **Single Strategy**：整个集群或整机统一切分为同一种规格（例如全部是 `mig-1g.10gb` 或 `mig-3g.40gb`）。**调度器最为友好**，不存在由于碎片导致的资源锁定无法调度；
- **Mixed Strategy**：单张卡内切分为多种不同大小的实例（例如 1 个 3g.40gb 承载小模型微调，2 个 2g.20gb 承载并发推理）。虽然算力贴合业务需求，但一旦某个 2g 实例被 Pod 占用，无法动态重组为更大的 3g 实例，容易产生**节点内部物理碎片（Hardware Fragmentation）**。

---

## §5 三方案对比：隔离强度与调度弹性无法同时最大化

| 评估维度 | Time-Slicing（时间分片） | CUDA MPS（多进程服务） | MIG（多实例 GPU） |
| :--- | :--- | :--- | :--- |
| **隔离层次** | 驱动层时分复用（软隔离） | 用户态服务端共享上下文（软隔离） | **硬件硅片电路级切分（强物理隔离）** |
| **硬件要求** | 所有 NVIDIA GPU 均通用 | Kepler 架构及以上 | **仅限 A100 / H100 / B200 等数据中心架构** |
| **算力并发性** | 串行执行，排队等待时间片 | **并发执行，多任务同时占满 SM** | **硬件并行，各实例独占 SM 与流水线** |
| **显存带宽隔离**| ❌ 无隔离，互相争抢总线 | ❌ 仅限逻辑容量限制，带宽抢占 | **✅ 物理独占对应内存通道与 L2 缓存** |
| **故障爆炸半径**| 中（OOM 互锁导致 Pod 异常） | **高（单个进程段错误波及所有客户端）** | **零（完全独立的硬件故障与重置域）** |
| **调度与动态性**| 极高（仅需修改配置文件的副本数）| 高（守护进程自动管理连接） | 较低（动态重切分需要排空所有实例任务） |
| **典型适用场景**| 研发测试环境、批处理离线吞吐任务 | **中低吞吐、低显存占用的微服务推理** | **金融级多租户集群、高可用大模型推理生产线** |

> **表 1**：三方案的取舍不是性能高低，而是隔离强度、调度弹性与故障爆炸半径之间的不可兼得。

---

## §6 CDI 声明 MIG 实例，把隔离策略固化为可审计的 Pod 清单

以下是一个生产环境中使用 CDI 规范直接声明 MIG 实例的标准化 Pod 配置，彻底告别旧版环境变量 Hook：

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: llm-embedding-service
  namespace: ai-serving
  labels:
    app.kubernetes.io/name: bge-large-embedding
spec:
  containers:
    - name: embedding-worker
      image: registry.example.com/ai/bge-large-zh:v1.5
      command: ["python3", "-m", "vllm.entrypoints.openai.api_server"]
      args:
        - "--model=/models/bge-large-zh"
        - "--gpu-memory-utilization=0.9"
      resources:
        limits:
          # 不变量 1：资源名必须匹配节点实际切分出的 MIG Profile，写错则永远 Pending
          nvidia.com/mig-1g.10gb: "1"
          cpu: "4"
          memory: "16Gi"
        requests:
          # 不变量 2：GPU requests 与 limits 相等，保证整份实例被独占而非超卖复用
          nvidia.com/mig-1g.10gb: "1"
          cpu: "2"
          memory: "8Gi"
      volumeMounts:
        - name: model-cache
          mountPath: /models
  volumes:
    # 不变量 3：模型走共享 PVC，避免每个副本重复拉取权重
    - name: model-cache
      persistentVolumeClaim:
        claimName: pvc-shared-nas-models
```

---

## 总结与重点回溯

GPU 虚拟化的选择从来不是「哪代技术更新」，而是对隔离强度、调度弹性与故障爆炸半径的三角权衡。CDI 解决的是「设备如何被确定性挂载」，Time-Slicing / MPS / MIG 解决的是「一张卡如何被安全共享」；前者是前提，后者才是策略。

只要拿下面这张表逐条对照业务 SLA 与故障容忍度，就能在三种虚拟化路线之间做出可审计的取舍：

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 设备挂载优先 CDI 声明式契约 | 需 containerd 1.7+ / K8s 1.28+ 与支持 CDI 的插件；旧栈仍需 Hook | §1 | 图 1 |
| Time-Slicing 仅用于无 SLA 的共享 | 无显存硬配额，OOM 会跨 Pod 传导；高并发下切换抖动放大尾部延迟 | §2 | 图 2 |
| MPS 适合小显存、高并发推理 | 共享地址空间使单点非法访存扩散至整组客户端 | §3 | 图 3 |
| MIG 用于多租户与高可靠生产 | 仅 A100 / H100 / B200 等架构；动态重切分需排空实例 | §4 | 图 4 |
| Single 策略优先于 Mixed | Mixed 贴合负载却制造节点内物理碎片，无法动态重组 | §4.2 | 图 5 |
| 隔离强度与调度弹性不可兼得 | 选型变量是 SLA 与故障容忍度，而非单卡利用率 | §5 | 表 1 |

## 参考资料

- NVIDIA Multi-Instance GPU (MIG) User Guide: <https://docs.nvidia.com/datacenter/tesla/mig-user-guide/>
- Container Device Interface (CDI) Specification: <https://tags.cncf.io/container-device-interface>
- NVIDIA Multi-Process Service (MPS) Overview: <https://docs.nvidia.com/deploy/mps/index.html>
- 站内关联：[Kubernetes 调度器资源账本](/writing/k8s-scheduler-resource-ledger)

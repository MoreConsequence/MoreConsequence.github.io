---
title: "Agent Substrate 高密度 Actor 多路复用与资源池化"
description: "深入剖析 Google AX 底层核心计算引擎 Agent Substrate 如何打破 Pod 物理边界，在单个宿主工作池内高并发编排数百个 Agent Actor，并解释协程级调度与 cgroups v2 细粒度资源切片的实现机理。"
publishedAt: "2026-09-28"
updatedAt: "2026-12-07"
tags: ["Google AX", "Kubernetes", "AI Agent", "Agent Substrate", "cgroups v2", "并发模型"]
series: "Google AX 架构解密与云原生 Agent 编排"
category: "大模型与智能体系统"
draft: false
featured: false
---

**TL;DR：** 一 Pod 一 Agent 的密度上限，不由节点核数决定，而由“峰值请求 × 空闲占比”共同锁死。Agent Substrate 把 Worker Pod 变成常驻资源池，在进程内用异步协程与 cgroups v2 子目录承载数百个 Actor：计算期挂载配额，等待期写回极小配额并让出 CPU。共享的是调度与资源池，不是用户空间；每个 Actor 仍由 gVisor Sentry 隔开。本文拆解这套双层调度、呼吸式配额与沙箱隔离的边界。

## 前言

传统 Kubernetes 的调度粒度是 Pod。对稳定 QPS 的微服务，这没问题；对一个大部分时间在等模型、等审批的 Agent，Pod 的静态配额会把“等待”也计成“占用”。密度死锁不是节点不够大，而是记账单位错了。

Agent Substrate 的思路是把记账单位从 Pod 下沉到 Actor：Worker Pod 只向 Kubelet 承诺一份固定资源，内部再按 Actor 的活跃状态动态切分。理解它，需要分别看调度、cgroup、隔离与通信四层。

> **核心命题卡**
> - **核心问题**：如何在不牺牲隔离与状态的前提下，让单个 Worker 承载远超 Pod 数量的 Agent 会话，并在等待期真正归还 CPU？
> - **核心判断**：密度来自“两层调度 + 动态配额”，安全来自“共享调度池但不共享用户空间”；两者缺一，要么退化成高密但不安全的进程池，要么退化成安全但低密的 Pod 模型。
> - **适用边界**：适用于空闲占比高、单 Actor 峰值资源可控、需要执行不可信代码的 Agent；持续满负荷或强 GPU 独占的负载不应按此模型估算密度。
> - **跳读索引**：密度死锁 → §1；双层架构 → §2；cgroups 呼吸式配额 → §3；gVisor 隔离 → §4；连接复用 → §5；与 Ray 的边界 → §6。

---

## §1 一 Pod 一 Agent 的密度死锁，来自调度粒度与活跃脉冲不匹配

先用一个示例节点把“密度死锁”量化。注意这些数字用于说明负载形状，不是生产压测结果。

```text
# 不变式：Pod 配额按峰值预留，Agent 的大部分挂钟时间却不产生可运行任务
传统 K8s Pod 资源占用透视（示例负载）：
┌────────────────────────────────────────────────────────────────────────┐
│ 节点物理 CPU 配额 (示例: 64 Cores)                                     │
├──────────────┬──────────────┬──────────────┬──────────────┬────────────┤
│ Pod-1 (2C)   │ Pod-2 (2C)   │ Pod-3 (2C)   │ ...          │ Pod-30 (2C)│
│ [大部分空转] │ [大部分空转] │ [大部分空转] │              │ [大部分空转]│
└──────────────┴──────────────┴──────────────┴──────────────┴────────────┘
示例整机有效 CPU 利用率：通常仅个位数百分比（负载形状示意，非压测值）
```

> **图 1**：配额按峰值预留、等待期又无法归还，是密度死锁的根源；节点核数只决定上限，不决定有效利用率。

假设一个 64 核 256GB 的示例节点，运行多个交互式 Coding Agent。每个 Agent 的挂钟生命周期可能长达半小时，但真正执行编译、脚本或 Git 操作的时间只占一小段；其余时间在等 Token、等 API、等人审批。

- 微服务 Pod 持续承载 QPS，CPU 利用率可以稳定在健康区间；
- Agent Pod 的峰值请求按“编译/测试”预留，空闲期却无法把配额还给邻居；
- 超卖能提高账面密度，但并发构建会触发 CPU 争抢与内存突发，OOM Killer 会误杀邻居。

根因在于 kube-scheduler 以 Pod 为不可分割粒度做静态配额。它看不到 Pod 内部以秒级、毫秒级交替的“活跃—静默”脉冲，也就无法在静默期把资源重新分配。

---

## §2 第二层微调度器：Worker Pod 是资源池，不是 Agent 的宿主

Agent Substrate 不是替代 Kubernetes，而是在节点之上加一层专门服务 Agent 的微调度器：Kubelet 只看到少量 Worker，Worker 内部再调度 Actor。

```text
# 不变式：Kubelet 只保障 Worker 健康，Actor 的创建、挂起与回收由 Substrate 运行时负责
                  ┌────────────────────────────────────────────────────────┐
                  │          Agent Substrate 物理与逻辑双层架构            │
                  └────────────────────────────────────────────────────────┘
                                              │
    [ Kubernetes 集群视角 ]                   │  (只看到极少量的静态 Worker Pod)
    ┌─────────────────────────────────────────▼────────────────────────────────────────┐
    │  Kubelet Daemon                                                                  │
    │    └── 托管静态 DaemonSet Pod: `agent-substrate-worker` (配额: 32C / 128GiB)       │
    └─────────────────────────────────────────┬────────────────────────────────────────┘
                                              │
    [ Agent Substrate 内部视角 ]              │  (内部高密托管数百个动态 Agent Actor)
    ┌─────────────────────────────────────────▼────────────────────────────────────────┐
    │  agent-substrate-worker 核心进程                                                  │
    │                                                                                  │
    │   ┌──────────────────────────────────────────────────────────────────────────┐   │
    │   │  Actor Supervisor & Dispatcher (轻量级协程与事件循环)                      │   │
    │   │  • 活跃 Actor 注册表 (Active Registry: 数百 Sessions)                     │   │
    │   │  • I/O 多路复用等待队列 (Waiting Queue: 监听 gRPC / LLM SSE / Webhook)     │   │
    │   └───────────────────────┬──────────────────────────────────────────────────┘   │
    │                           │ 派发就绪 Actor                                       │
    │                           ▼                                                      │
    │   ┌──────────────────────────────────────────────────────────────────────────┐   │
    │   │  Dynamic cgroups v2 Controller (动态资源切片控制器)                       │   │
    │   │  • 计算活跃期: 挂载到 /sys/fs/cgroup/ax/actors/{id} (cpu.max = 200000)   │   │
    │   │  • 静默等待期: 动态写回 cpu.max = 0 (完全剥离调度权重)                     │   │
    │   └───────────────────────┬──────────────────────────────────────────────────┘   │
    │                           │ 沙箱边界注入                                         │
    │                           ▼                                                      │
    │   ┌──────────────────────────────────────────────────────────────────────────┐   │
    │   │  gVisor Micro-Sandbox Pool (轻量级用户态沙箱实例池)                       │   │
    │   │  ┌───────────────────────┐             ┌───────────────────────┐         │   │
    │   │  │ Actor-001 (Sentry 内核)│             │ Actor-089 (Sentry 内核)│   ...   │   │
    │   │  │  • 隔离工作区文件系统 │             │  • 隔离工作区文件系统 │         │   │
    │   │  └───────────────────────┘             └───────────────────────┘         │   │
    │   └──────────────────────────────────────────────────────────────────────────┘   │
    └──────────────────────────────────────────────────────────────────────────────────┘
```

> **图 2**：Agent Substrate 把 Kubelet 的调度粒度收敛为 Worker，把 Agent 的调度粒度下沉为 Actor；两层之间用固定资源合同解耦。

### 宿主解耦：Worker 是资源池，不是 Agent 的宿主

管理员通过 DaemonSet 在节点上部署 1~2 个大型 Worker，声明固定 CPU 与内存。Kubelet 只负责该进程的健康，不再随 Agent 数量创建、销毁 Pod。

提交到集群的 `Task` 被控制器下发给 Worker，转化为内部 Actor。Pod 数量不再随 Agent 数量线性增长，Worker 成为可复用、可超分的资源池。

### 双层调度：L1 选节点，L2 管协程

- **L1（宏观）**：`ax-controller-manager` 根据内存余量与约束把 `Task` 路由到节点 Worker；
- **L2（微观）**：Substrate 运行时用异步协程池管理 Actor 的思考流、工具回调与网络监听，不依赖 Linux 线程一对一映射；
- **两层合同**：L1 只承诺 Worker 配额，L2 在配额内做超分与回收，避免调度器同时理解 Pod 与 Actor 两套状态。

---

## §3 呼吸式 cgroups v2 配额让空闲 Actor 真正让出 CPU

密度能否成立，最终取决于内核是否愿意在 Actor 等待时收回配额。Agent Substrate 用 cgroups v2 的动态 `cpu.max` 做这件事。

### 静态 cgroup 的问题不是隔离弱，而是配额不会呼吸

标准容器启动时由 shim 写入 `cpu.max`，之后无论进程是否 sleep，配额都留在该 cgroup。对微服务这没问题；对大部分时间在等待的 Agent，静态配额等于把空闲也计成占用。

### 状态跃迁驱动配额：ACTIVE 挂满，WAITING 让出

```text
# 不变式：每个 Actor 独占一个 cgroup 子目录，cpu.max 随状态跃迁动态改写
/sys/fs/cgroup/ax-worker.slice/
  ├── cgroup.subtree_control (+cpu +memory +io)
  ├── actor-001/
  │     ├── cpu.max          # 动态可变！
  │     ├── memory.high      # 弹性内存防线
  │     └── memory.max       # 硬性 OOM 边界
  └── actor-002/
        ├── cpu.max
        ├── memory.high
        └── memory.max
```

> **图 3**：每个 Actor 拥有独立 cgroup 子目录；状态机改写的是配额文件，不是进程归属，因此无需搬迁进程。

```rust
// 不变式：ACTIVE 与 WAITING 只改 cpu.max，不重建 cgroup，也不搬迁进程
// 伪代码：Agent Substrate 动态 cgroup 配额状态机
impl ActorLifecycleManager {
    pub async fn transition_to_active(&self, actor_id: &str) -> Result<()> {
        let cgroup_path = format!("/sys/fs/cgroup/ax-worker.slice/{}/cpu.max", actor_id);
        // 瞬间赋予 2 核突发算力配额 (200,000 / 100,000)
        tokio::fs::write(&cgroup_path, "200000 100000").await?;
        Ok(())
    }

    pub async fn transition_to_waiting(&self, actor_id: &str) -> Result<()> {
        let cgroup_path = format!("/sys/fs/cgroup/ax-worker.slice/{}/cpu.max", actor_id);
        // 仅保留微量保活权重，剥离绝大部分调度配额，彻底让出 CPU
        tokio::fs::write(&cgroup_path, "1000 100000").await?;
        Ok(())
    }
}
```

```text
# 不变式：配额变化与 Actor 状态跃迁必须同源，避免“状态已挂起但配额未收回”
           Actor 状态跃迁与 cgroups 配额动态伸缩时序

     [ Agent 发起模型推理 ]                [ LLM 首包 Token 到达 ]
              │                                      │
              ▼                                      ▼
    状态变更为 WAITING                     状态变更为 ACTIVE
    Substrate 写入 cpu.max = 1000          Substrate 写入 cpu.max = 200000
    释放绝大部分 CPU 调度周期              恢复到该 Actor 的配额上限
    ──────────┬──────────────────────────────────────┬─────────────► 时间轴
              │                                      │
              └───────── 处于极致休眠态 ──────────────┘
                         节点 CPU 占用接近空闲
```

> **图 4**：ACTIVE 与 WAITING 的切换只改写 `cpu.max`，不重建 cgroup；等待期让出的配额可以被其他 Actor 立即使用。

这套机制常被称为“呼吸式配额”。它不承诺每个 Actor 永远拥有固定核数，而是承诺：计算期能拿到上限，等待期不占着配额。代价是调度器必须准确识别状态跃迁；一旦状态判断错误，Actor 要么被饿死，要么白白占用资源。

---

## §4 共享的是调度池，不是用户空间：gVisor 负责隔离任意 Shell

多个 Actor 共享一个 Worker 进程，最自然的担心是：一个 Agent 执行 `rm -rf /` 或死循环，会不会拖垮整个 Worker？答案取决于“共享”发生在哪一层。

Agent Substrate 共享调度与资源池，但不共享操作系统用户空间。每个 Actor 的代码与 Shell 运行在独立的 gVisor Sentry 中。

```text
# 不变式：Actor 之间不共享 VFS、PID 命名空间或网络栈，宿主机内核只看到 runsc 的系统调用
                    ┌──────────────────────────────────────────────┐
                    │      Agent Substrate 的沙箱多实例隔离架构    │
                    └──────────────────────────────────────────────┘
                                           │
  ┌────────────────────────────────────────▼────────────────────────────────────────┐
  │ 物理宿主机 Linux 内核 (Host Kernel)                                             │
  └────────────────────────────────────────┬────────────────────────────────────────┘
                                           ▲ (仅放行不可绕过的基础系统调用: futex/epoll)
                                           │
  ┌────────────────────────────────────────┼────────────────────────────────────────┐
  │  gVisor runsc 隔离边界 (Ring 3 用户态) │                                        │
  │                                        │                                        │
  │   ┌───────────────────────────────┐    │   ┌───────────────────────────────┐    │
  │   │  Actor-A: Sentry 内核         │    │   │  Actor-B: Sentry 内核         │    │
  │   │  • 专有虚拟文件系统 (VFS2)    │    │   │  • 专有虚拟文件系统 (VFS2)    │    │
  │   │  • 独立进程树 (PID 1 ~ PID N) │    │   │  • 独立进程树 (PID 1 ~ PID N) │    │
  │   │  • 隔离网络命名空间 (Netstack)│    │   │  • 隔离网络命名空间 (Netstack)│    │
  │   │  • 执行: rm -rf / (仅破坏沙箱)│    │   │  • 完全不受 A 的行为影响      │    │
  │   └───────────────────────────────┘    │   └───────────────────────────────┘    │
  └────────────────────────────────────────┴────────────────────────────────────────┘
```

> **图 5**：共享发生在调度池与资源池，隔离发生在用户态内核；Actor 的破坏性操作被限制在自己的虚拟文件系统与进程树内。

- **文件系统隔离**：Actor 只看到自己的挂载命名空间，挂载点映射到各自的 Workspace 目录；
- **进程树隔离**：Actor 内可以 `fork` 多个子进程，在它看来自己是 `PID 1`；宿主机只看到 `runsc` 托管的用户态对象；
- **网络栈隔离**：连接走 gVisor 自带的用户态网络栈，再透明重定向到 `ax-gateway-proxy`，物理网卡不暴露给 Agent。

因此，`rm -rf /` 最多破坏该 Actor 的虚拟文件系统；死循环会被 cgroup 配额与调度器限制在单个 Actor 的份额内。真正的风险转移到运行时自身：如果状态判断或沙箱配置出错，隔离边界就会失效。

---

## §5 连接合并把数百条会话压成一条上游复用通道

密度提高后，新的瓶颈会从 CPU 转到连接数：如果每个 Actor 都独立向模型供应商建立 TLS 连接，节点很快会耗尽端口与握手预算。

Agent Substrate 在节点内引入连接合并代理：Actor 与 Worker 之间走 Unix Domain Socket 或共享内存环形缓冲，Worker 对外只维护少量 HTTP/2 或 HTTP/3 复用连接。

```mermaid
graph TD
    %% 不变式：Actor 之间只在本机复用，上游连接由 Substrate 统一池化
    subgraph Agent Substrate Worker Node
        A1[Actor 01 会话] -->|UDS 内部通道| Mux[Substrate 内部流复用引擎]
        A2[Actor 02 会话] -->|UDS 内部通道| Mux
        An[Actor N 会话] -->|UDS 内部通道| Mux
        
        Mux -->|单条 HTTP/2 多路复用长连接| Out[上游模型与控制面网关]
    end
    
    Out --> LLM[大模型供应商集群]
    Out --> K8s[K8s 控制面]
```

> **图 6**：节点内用 UDS/共享内存收敛会话，节点外用少量 HTTP/2/3 长连接承接上游；复用发生在连接层，不改变模型侧限流。

- **节点内零拷贝**：Actor 与 Substrate 之间使用 UDS 或共享内存，避免 TCP Loopback 的额外拷贝；
- **上游长连接池化**：无论节点内有多少 Actor，对外请求复用预建连接，减少重复 TLS 握手；
- **边界**：复用降低的是连接与握手开销，不改变模型侧的速率限制；配额仍需在 `Model` 或网关层单独治理。

---

## §6 与 Ray Actor 的分水岭不在调度算法，而在“是否假定代码可信”

有分布式背景的工程师常把 Agent Substrate 与 Ray Actor 类比。两者都做 Actor 调度，但设计前提相反：Ray 假定代码可信，Substrate 假定代码不可信。

| 对比维度 | Ray Actor 架构 | Google Agent Substrate 架构 |
| :--- | :--- | :--- |
| **设计初心** | 分布式 Python 机器学习计算、参数服务器与状态维护 | **完全自主不可信 AI Agent 的云原生编排与长时执行** |
| **安全隔离能力** | **弱**（多个 Actor 共享 Python 运行时与宿主权限） | **强**（每个 Actor 强制运行在独立的 gVisor 用户态沙箱内） |
| **代码执行权限** | 仅运行预先定义好的可信 Python 函数与类 | **允许 Agent 执行任意外部生成的 Bash/Python/二进制代码** |
| **休眠资源释放** | 基于内存驻留，空闲时仍需占用常驻线程与显存 | **挂起后释放 CPU，恢复时延取决于快照大小** |
| **云原生对齐度** | 依赖自身 Raylet 与 GCS，与 K8s 调度体系存在两层隔阂 | **原生集成 K8s cgroups v2、CRD 与 OCI 容器运行时规范** |
| **工具生态集成** | 需手写 Python RPC 封装 | **原生集成 MCP（Model Context Protocol）与 Workspace 热装载** |

> **表 1**：Ray 与 Agent Substrate 的差异不在调度算法，而在信任假设；信任假设决定了是否需要为每个执行单元准备独立沙箱。

这不是说 Ray 不适合 Agent。若 Agent 只调用受信任的 Python 函数、没有任意 Shell 与不可信输入，Ray 的调度与生态更成熟。分水岭在于是否允许执行模型即时生成的任意代码。

---

## 总结与重点回溯

**核心设计法则：高密度不是把 Pod 塞得更满，而是把记账单位从 Pod 下沉到 Actor——让配额跟随活跃状态呼吸，让隔离退回到用户态内核。**

具体地说，Worker 只向 Kubelet 承诺固定资源，Actor 在内部按活跃状态借还配额；调度、cgroup 切片、gVisor 隔离与连接复用各自只负责一段边界。

这套模型成立的前提是三条边界同时守住：状态跃迁必须准确、cgroup 改写必须与状态同源、沙箱必须真正隔离用户空间。任何一条失守，高密度都会退化成高故障率。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 密度死锁源于 Pod 级静态配额 | 负载活跃比高或峰值可预测时，Pod 模型仍更简单 | §1 | 图 1 |
| Worker Pod 作为固定资源池 | 单 Worker 过大时，故障爆炸半径也随之扩大 | §2 | 图 2 |
| L1 选节点，L2 管协程 | L2 需要准确掌握 Actor 状态与内存余量 | §2 | 图 2 |
| cgroups v2 子目录按 Actor 切片 | 内核版本与 cgroup 委托配置必须支持 | §3 | 图 3、图 4 |
| ACTIVE/WAITING 只改 `cpu.max` | 状态误判会导致饿死或配额泄漏 | §3 | 图 4 |
| 共享调度池但不共享用户空间 | gVisor 的 I/O 与 GPU 兼容性需单独评估 | §4 | 图 5 |
| 连接合并降低握手与端口压力 | 不改变模型侧限流，仍需独立配额治理 | §5 | 图 6 |
| 与 Ray 的分水岭是代码信任假设 | 代码可信且无任意 Shell 时，Ray 更合适 | §6 | 表 1 |

> **表 2**：本文八条核心判据的成立前提、失效边界与正文证据位置回溯。

*(注：文中的节点规格、Actor 数量与利用率区间用于说明负载形状，不是生产压测结果；实际密度受单 Actor 峰值内存、快照策略、gVisor 开销与上游限流共同约束。)*

---

## 参考资料

1. **Google AX Agent Substrate 架构规范**：[agentexecutor.io/docs/architecture/substrate](https://agentexecutor.io/docs/architecture/substrate)
2. **Linux Kernel cgroups v2 官方规范文档**：[kernel.org/doc/Documentation/cgroup-v2.txt](https://www.kernel.org/doc/Documentation/cgroup-v2.txt)
3. **Google gVisor 用户态内核（Sentry）实现原理**：[gvisor.dev/docs/architecture_guide/sentry/](https://gvisor.dev/docs/architecture_guide/sentry/)
4. **Tokio 异步事件调度器工程实践**：[tokio.rs/tokio/tutorial](https://tokio.rs/tokio/tutorial)
5. **Ray Distributed Actor 架构白皮书**：[docs.ray.io/en/latest/ray-core/actors.html](https://docs.ray.io/en/latest/ray-core/actors.html)

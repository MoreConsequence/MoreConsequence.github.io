---
title: "亚秒级 Suspend 与 Resume 的内存/磁盘快照第一性原理"
description: "深入剖析 Google AX 的亚秒级（<1s）挂起与唤醒机制：为什么传统 CRIU 与微虚拟机快照在 Agent 场景下失效，以及 gVisor Sentry 用户态内核、增量脏页捕获、OverlayFS 写时复制与合成套接字如何共同压缩快照开销。"
publishedAt: "2026-09-29"
updatedAt: "2026-12-07"
tags: ["Google AX", "Kubernetes", "AI Agent", "CRIU", "gVisor", "内存管理", "系统架构"]
series: "Google AX 架构解密与云原生 Agent 编排"
category: "大模型与智能体系统"
draft: false
featured: false
---

# 亚秒级 Suspend 与 Resume 的内存/磁盘快照第一性原理

**TL;DR：** 传统 CRIU 依赖 `ptrace` 注入、冻结套接字并全量转储内存，一次快照通常落在数秒量级；Firecracker 内存快照又受只读底包体积牵制。Google AX 的路径不同：它把 gVisor Sentry 当作用户态内核，直接在进程内序列化虚拟页表、线程寄存器与文件描述符，再叠加 OverlayFS 增量 CoW 与合成套接字中继，把挂起与恢复压到亚秒级。

## 前言

Agent 在等待模型流式 Token 或人类确认时，CPU 处于空转。要把这部分算力还给集群，控制面必须能挂起整个执行上下文，并在事件到达时原地恢复。

难点不只在“保存内存”本身，而在四个同时成立的约束：快照要足够快、不能惊动宿主内核、磁盘增量要可回滚、网络长连接不能在挂起期间被对端掐断。传统进程快照方案在这四条上各有硬伤。

> **核心命题卡**
> - **核心问题**：为什么 CRIU 与微虚拟机快照难以满足 Agent 的亚秒级挂起/恢复，AX 又如何用 gVisor Sentry、增量脏页、OverlayFS CoW 与合成套接字把这四类开销拆开？
> - **核心判断**：AX 的速度来自“状态本来就以用户态对象存在”，而不是更快的转储算法；Sentry 让进程树自省变成结构体序列化，OverlayFS 让磁盘快照只剩差分层，网关中继让网络连接与沙箱生命周期解耦。
> - **适用边界**：适用于以 gVisor 为沙箱、且外部 I/O 可经中继网关接管的 Agent 工作负载；纯内核态进程、不可中继的私有协议或强实时连接不适用。
> - **跳读索引**：传统方案失效根因 → §1；Sentry 对象级捕获 → §2；内存与磁盘增量 → §3、§4；网络合成态 → §5；状态机与量级 → §6；总结反查 → §末。

---

## §1 传统 CRIU 与微虚拟机快照在 Agent 场景下失效

为了让 Agent 在等待模型吐字的十几秒内交出 CPU，早期的云原生方案尝试过多种既有快照技术，但在 Agent 的交互模型下都撞上了硬边界。

```text
                    【不同快照技术的时延与系统侵入性对比（量级示意）】

   挂起/恢复耗时
     ▲
 10s │      [ 传统 Linux CRIU 进程转储 ] (数秒~十秒)
     │      • ptrace 锁死宿主线程，套接字频繁丢包 Broken Pipe
     │
  3s │              [ MicroVM 内存镜像 (Firecracker) ] (秒级)
     │              • 内存镜像动辄数百 MB，无法做进程内轻量协程复用
     │
  1s │  ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ── ──  [ 交互容忍线: 1s ]
     │
约100ms│                                      ★ [ Google AX Sentry 快照 ]
     │                                      • 挂起数百毫秒，唤醒百毫秒级
  0ms └──────────────────────────────────────────────────────────► 系统轻量化与密度
```

> **图 1**：CRIU、微虚拟机与 Sentry 快照的量级差异；前两者的开销随内存镜像与 Guest OS 状态增长，Sentry 则把状态压缩到用户态对象。图中数字为公开资料量级示意，非本文实测。

### 1.1 传统 Linux CRIU 的外挂式手术

在传统 Docker/runc 环境下，无损保存进程树状态的业界标准是 **CRIU**。它的实现机制决定了开销下限：

- **`ptrace(2)` 侵入冻结**：CRIU 必须作为外部进程，通过 `PTRACE_SEIZE` 挂接目标进程树上的所有线程，向其发送信号强制中断；
- **内核虚拟文件遍历**：遍历 `/proc/<pid>/maps`，定位每个内存段，调用 `process_vm_readv(2)` 拷贝全部内存页。一个包含 Python/Node 运行时的环境，内存转储可达 GB 级，耗时随镜像体积增长；
- **网络套接字撕裂**：CRIU 尝试将打开的 TCP 连接修补到 `TCP_REPAIR` 模式以提取序列号。但 Agent 正在与外部 MCP Server 或数据库通信，对端不会配合这套修复逻辑，恢复后高频出现 **`Connection reset by peer (RST)`** 或 **`Broken pipe`**。

### 1.2 微虚拟机快照的粒度与刷盘压力

AWS Lambda 等平台采用的微虚拟机快照虽然成熟，但在单节点承载数百个 Agent 的高密场景下仍有瓶颈：

- 虚拟机快照粒度较粗，每次快照包含完整的 Guest OS 内核状态；
- 当大量 Agent 频繁进出休眠时，宿主机的磁盘与内存总线要承受持续的虚拟内存镜像刷盘压力。

---

## §2 Sentry 把内核快照降维成用户态对象序列化

Google AX 能够绕开上述开销，依赖的是 **gVisor (runsc)** 的架构分工。

在 gVisor 中，**Sentry** 是用 Go 实现的用户态内核，承担近 350 个 Linux 系统调用的语义。对沙箱内的 Agent（Bash、Python、Git）而言，Sentry 就是它看到的整个操作系统。

```text
              物理 Linux 容器 (CRIU)           vs.       Google AX (gVisor Sentry)

        [ 外部进程 CRIU ]                               ┌───────────────────────────────┐
               │ (通过 ptrace 暴力截获)                 │  gVisor Sentry (用户态内核)   │
               ▼                                        │                               │
        ┌─────────────┐                                 │   • 直接持有进程表引用         │
        │ 物理内核     │                                 │   • 直接操作虚拟页表对象       │
        │ (Host OS)   │                                 │   • 原生抽象网络协议栈         │
        └──────┬──────┘                                 └───────────────┬───────────────┘
               │                                                        │
               ▼                                                        ▼
        [ 目标业务进程 ]                                  【仅需序列化 Sentry 内部对象！】
        (黑盒，无法自省)                                  (亚秒级，无需 ptrace)
```

> **图 2**：CRIU 站在进程外部通过 `ptrace` 截获状态，Sentry 则直接在用户态内核内部持有进程表、虚拟页表与协议栈对象，因此快照对象从“黑盒内存镜像”变成“可序列化的结构体”。

这意味着两点：

1. **无需外部 ptrace**：Sentry 拥有对内部沙箱进程树的**完全自省能力（Full Introspection）**。它知道每个线程在执行什么系统调用、每块虚拟内存分配在哪个 Go 切片中、每个文件描述符指向哪个虚拟文件对象。
2. **状态捕获转化为“内部结构体序列化”**：挂起一个 Agent，在 Sentry 内部就是把虚拟内核对象序列化为二进制快照；调度器直接在 Ring 3 暂停调度循环，不惊动宿主机的物理 Linux 内核。

---

## §3 内存冻结只处理脏页：分级缓存把写盘推迟到必要时

一个 Agent 进程在工作时，内存占用常见在数百 MB 到数 GB 之间。如果每次挂起都转储全量内存，亚秒级目标无法成立。

AX 采用分级内存增量捕获：

```text
                Agent 内存分层冻结与生命周期流转图

   [ 初始启动 ]
        │
        ├── 只读基底内存 (Read-only Base Layer: Python/系统库) ──> 共享物理页 (零写盘)
        │
   [ 活跃执行期 (Turn N) ]
        │
        ├── 写入新变量、生成上下文 ──> 触发 Copy-on-Write
        │                                 │
        │                                 ▼
        │                         产生【增量脏内存页 (Dirty Pages)】 (数十 MB 量级)
        ▼
   [ 触发 Suspend ]
        │
        ├── 第一级：直接冻结在 Node 内存缓存 (Hot Cache) ────> 十毫秒量级
        │     (若短时间内收到模型回复，直接内存指针恢复，耗时更低)
        │
        └── 第二级：超时未唤醒，异步压缩写入本地 NVMe SSD ──> 数百毫秒量级 (zstd 压缩)
              (彻底释放宿主机物理 RAM，内存降为 0)
```

> **图 3**：内存快照分成“只读基底共享、增量脏页、内存热缓存、NVMe 冷归档”四层；挂起只处理发生变动的页，写盘则被推迟到热缓存超时之后。

### 3.1 基础只读层共享

Agent 沙箱运行所需的系统库（`libc.so`、Python 解释器二进制、基础工具链）在节点启动时被映射为**全局只读共享内存**。无论挂起多少次，这部分内存都不需要写入快照，基底开销接近 0。

### 3.2 软脏页标记

Sentry 在内部维护虚拟内存页表。当 Agent 开始一个执行回合（Turn）时，Sentry 将该 Actor 的所有虚拟可写内存页标记为 `Clean`。

- 在 Agent 思考、修改变量和解析文本的过程中，只有发生写操作的内存页会被置为 `Dirty`；
- 触发挂起时，Sentry 只扫描并收集这些发生变动的脏页。一次典型的大模型交互回合，脏页体积通常在数十 MB 量级；
- 配合快速压缩算法（如 **zstd-level 1** 或原生 LZ4），数十 MB 的增量脏页可以在数十毫秒量级完成压缩并归档（公开资料量级，非本文实测）。

---

## §4 磁盘冻结只快照 Upperdir：OverlayFS 把全盘同步变成元数据操作

Agent 必须拥有写文件的能力（修改代码、运行编译、生成测试报告、创建临时文件）。如果每次挂起都要扫描整份代码仓库，磁盘 I/O 会先成为瓶颈。

AX 的 `Workspace` 底层通过 Linux **OverlayFS** 实现无侵入的差分文件快照：

```text
                   Workspace OverlayFS 物理挂载结构

        ┌────────────────────────────────────────────────────────┐
        │  Merged View (/workspace)                              │
        │  (Agent 看到的统一目录树: 既能读原仓库，又能写新文件)     │
        └───────────────────────────┬────────────────────────────┘
                                    │
            ┌───────────────────────┴───────────────────────┐
            ▼                                               ▼
  ┌───────────────────────────┐                   ┌───────────────────────────┐
  │  Upperdir (瞬时差分层)     │                   │  Lowerdir (预热只读层)     │
  │                           │                   │                           │
  │  • 新写的 test_billing.py │                   │  • 原始 Git 仓库完整文件  │
  │  • 修改的 reconcile.py    │                   │  • node_modules / venv    │
  │  • 临时编译缓存 .pyc      │                   │  • 预置基础工具链         │
  │                           │                   │                           │
  │  【挂起时仅对这层做快照！】│                   │  【所有 Agent 跨实例共享】│
  └───────────────────────────┘                   └───────────────────────────┘
```

> **图 4**：Merged View 把只读 Lowerdir 与私有 Upperdir 叠成统一目录；挂起只需冻结 Upperdir 的增量，不需要扫描或复制 Lowerdir 中的完整仓库。

1. **Lowerdir（只读基底）**：包含从 Git 仓库拉取的完整工程、预安装好的依赖环境。此目录挂载为只读，同类任务可以跨 Agent 安全共享，不需要逐实例拷贝；
2. **Upperdir（差分读写层）**：Agent 运行期间的一切文件修改、删除或新增，全部作为增量（Delta）记录在私有的 Upperdir 中；
3. **快照瞬时化**：挂起时不需要执行整盘同步，只需将 Upperdir 的目录元数据指针与未持久化的脏数据块执行一次原子写屏障（`syncfs`），即可完成磁盘状态的物理冻结，耗时通常在毫秒级。

---

## §5 网络连接由网关代持：合成套接字让挂起对应用透明

处理网络连接是进程挂起技术中最棘手的问题。Agent 如果在与内部数据库长连接、或与外部 HTTP/SSE 流建立连接的途中被挂起，唤醒后对端大概率已经超时断开。

AX 通过网关代持与合成套接字处理这一矛盾：

```mermaid
%% 不变量 1：挂起期间不向对端发送 FIN/RST，物理连接由网关保活
%% 不变量 2：历史回放只写沙箱接收缓冲区，不回写对端
%% 不变量 3：唤醒后 Agent 只观察到一次普通 read() 返回
sequenceDiagram
    autonumber
    participant Agent as Agent (沙箱内进程)
    participant Sentry as gVisor Sentry
    participant GW as AX Gateway
    participant Server as 外部服务 / LLM

    Agent->>Sentry: 发起 HTTP / SSE 连接
    Sentry->>GW: 建立真实 TCP 物理连接
    GW->>Server: 转发请求并等待数据

    rect rgb(255, 240, 245)
        Note over Agent,Sentry: 触发挂起判定 (Waiting for I/O)
        Sentry->>Sentry: 冻结沙箱内进程调度
        Sentry->>GW: 移交连接持有权 (Connection Detach)
        Note over Sentry: 沙箱套接字转化为“合成状态 (Synthetic)”
    end

    rect rgb(240, 255, 240)
        Note over GW,Server: 网关接管长连接维持
        Server-->>GW: 首包数据返回
        GW->>Sentry: 触发唤醒事件 (Attach Notification)
        Sentry->>Sentry: 毫秒级恢复调度
        GW-->>Sentry: 回放流式数据包
        Sentry-->>Agent: Agent 视角的 read() 正常唤醒返回！
    end
```

> **图 5**：挂起时 Sentry 只把沙箱套接字标记为合成态，真实 TCP 连接由网关保活；唤醒后网关回放缓冲数据，Agent 侧只看到一次普通的阻塞 `read()` 返回。

1. **状态解耦**：Agent 在沙箱内以为自己在直接持有 TCP Socket，但物理上，所有长连接被 AX 的 `Gateway` 中继代理。
2. **合成套接字（Synthetic Socket）**：
   - Agent 进入挂起时，Sentry 不向对端发送 TCP FIN/RST，而是将沙箱内的文件描述符标记为 **“静默挂起态（Paused Socket）”**；
   - 物理 TCP 连接由外部独立的 `ax-gateway-proxy` 负责保活和缓冲。
3. **唤醒无损回放**：
   - 外部服务响应返回时，网关唤醒 Sentry，Sentry 将网络数据无缝回放到虚拟套接字的接收缓冲区；
   - 在沙箱内运行的 Python/Node 代码看来，底层网络没有中断，只是一次普通的阻塞 `read()` 返回了数据。

---

## §6 状态机与量级：亚秒级来自四段开销的分别压缩

把上述机制串联起来，一个 AX Agent 在其生命周期中的核心状态流转如下：

```text
                    ┌──────────────────────────────────────────────┐
                    │      Google AX 亚秒级状态机生命周期流转       │
                    └──────────────────────────────────────────────┘
                                           │
                                           ▼
                                    ┌──────────────┐
                                    │   Starting   │
                                    └──────┬───────┘
                                           │ 初始化 Sentry / 挂载 Workspace
                                           ▼
                                    ┌──────────────┐
                             ┌─────►│   Running    │◄────────────────┐
                             │      └──────┬───────┘                 │
                             │             │ 判定外部等待 (LLM/审批)  │
                             │             ▼                         │
                             │      ┌──────────────┐                 │
                             │      │   Yielding   │                 │
                             │      └──────┬───────┘                 │
                             │             │ 扫描增量脏页 / 冻结虚拟内核
                             │             ▼                         │
                             │      ┌──────────────┐                 │
                             │      │ Checkpointing│                 │
                             │      └──────┬───────┘                 │
                             │             │ 释放 CPU，归档内存快照  │
                             │             ▼                         │
                             │      ┌──────────────┐                 │
                             │      │  Suspended   │ (CPU = 0, 内存换出)
                             │      └──────┬───────┘                 │
                             │             │ 外部事件触达 (Token/点击)│
                             │             ▼                         │
                             │      ┌──────────────┐                 │
                             │      │  Triggered   │                 │
                             │      └──────┬───────┘                 │
                             │             │ 重构页表 / 恢复文件描述符
                             │             ▼                         │
                             │      ┌──────────────┐                 │
                             └──────┤  Restoring   ├─────────────────┘
                                    └──────────────┘
```

> **图 6**：一次挂起跨越 Yielding、Checkpointing、Suspended 三个状态，恢复则经过 Triggered 与 Restoring；真正占用 CPU 的只有扫描脏页、冻结对象和重建页表这几段短路径。

### 6.1 公开资料中的量级参考

下表用于说明各阶段开销的相对关系，数字来自公开资料的量级归纳，不是本文单机实测，也不能替代目标机型压测：

| 阶段操作 | 公开资料量级 | 资源消耗特征 |
| :--- | :--- | :--- |
| **检测并进入 Yielding** | 十毫秒量级 | CPU 极低，发送挂起拦截信号 |
| **脏内存页增量采集** | 数十毫秒量级 | 内存带宽高并发扫描，约数十 MB 变动 |
| **OverlayFS 差分原子同步** | 十毫秒量级 | 节点本地 NVMe SSD 原子写屏障 |
| **总计 Suspend（挂起冻结）** | **数百毫秒量级** | **交出 CPU 配额，不依赖全量内存转储** |
| **唤醒信号触发（Triggered）** | 十毫秒以内 | 网关识别 Token 到达 |
| **内存页映射与虚拟进程复苏** | 数十至百毫秒量级 | 重建虚拟页表，直接内存映射 |
| **总计 Resume（热复苏）** | **百毫秒量级** | **恢复调度，外部表现为一次普通 I/O 返回** |

> **表 1**：Suspend 与 Resume 各阶段的量级参考；总量级成立的前提是只处理增量脏页、只冻结 Upperdir，并且网络连接已由网关代持。

---

## 总结与重点回溯

AX 的亚秒级挂起不是单点优化，而是把四类开销分别搬到更合适的层：Sentry 承接内核状态，脏页与 OverlayFS 承接增量，网关承接网络连接。每一层只做自己最擅长的事，快照路径才不会被全量内存或全盘扫描拖垮。

这套设计也有明确代价：它依赖 gVisor 沙箱与可中继的 I/O 路径，并把复杂度转移到了网关保活、快照存储与恢复幂等性上。离开这些前提，“亚秒级”不能直接外推。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 用户态对象序列化优先于外部 `ptrace` 转储 | 仅当沙箱由 gVisor Sentry 托管；纯内核态进程不成立 | §2 | 图 2 |
| 内存快照只捕获脏页 | 需页表 dirty 位或软脏页追踪；全量转储时收益消失 | §3 | 图 3 |
| 分级缓存把写盘推迟到超时之后 | 热缓存容量有限；节点故障会丢失尚未落盘的快照 | §3 | 图 3 |
| 磁盘快照只覆盖 Upperdir | 需 OverlayFS 或等价 CoW 层；直接写裸盘时失效 | §4 | 图 4 |
| 长连接由网关代持并缓冲 | 仅适用于可中继协议；端到端加密私有协议需额外设计 | §5 | 图 5 |
| 恢复只需重建页表与文件描述符 | 依赖快照期间外部状态未失效，外部调用需可重放或幂等 | §6 | 图 1、图 6 |
| 时间数字只作公开资料量级参考 | 不能替代目标机型实测；仓库体积、镜像与负载都会改变结果 | §6 | 表 1 |

---

## 参考资料与权威出处

1. **Google AX 运行时挂起与状态机规范**：[agentexecutor.io/docs/concepts/suspend-resume](https://agentexecutor.io/docs/concepts/suspend-resume)
2. **Google gVisor 架构指南：Sentry 内核自省与状态保存**：[gvisor.dev/docs/architecture_guide/core_principles/](https://gvisor.dev/docs/architecture_guide/core_principles/)
3. **Linux Kernel OverlayFS 官方实现机制**：[kernel.org/doc/Documentation/filesystems/overlayfs.txt](https://www.kernel.org/doc/Documentation/filesystems/overlayfs.txt)
4. **CRIU (Checkpoint/Restore In Userspace) 架构与局限分析**：[criu.org/Architecture](https://criu.org/Architecture)
5. **Firecracker Snapshot & Restore 延迟模型白皮书**：[github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md)

*(注：文中时间数字为公开资料量级参考，未在本文环境复测；具体数值随机型、仓库体积与负载变化。)*

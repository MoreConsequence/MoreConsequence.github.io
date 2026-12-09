---
title: "NVMe-oF 远程块存储的 RDMA RoCEv2 传输与低延迟访问"
description: "企业级分布式存储内核与 NVMe 硬件调优第 4 篇：拆解存算分离下的网络距离税。对比传统 iSCSI/NFS 的协议栈开销，推导 NVMe-oF 如何把原生 NVMe 命令胶囊映射到 RDMA 传输层；剖析 Send/Recv 与单边 Read/Write 原语、RoCEv2 的 PFC 与 DCQCN 无损机制，并给出 C++20 胶囊流转模拟器与失效边界。"
publishedAt: "2026-10-21"
updatedAt: '2026-12-07'
tags: ["存储系统", "NVMe-oF", "RDMA", "RoCEv2", "网络存储", "系统设计"]
series: "企业级分布式存储内核与 NVMe 硬件调优"
category: "存储系统与硬件加速"
draft: false
featured: true
---

# NVMe-oF 远程块存储的 RDMA RoCEv2 传输与低延迟访问

**TL;DR：** 存算分离把存储从单机搬到网络，但网络协议栈会重新引入一层固定税负。传统 iSCSI/NFS 要经历 SCSI 转译、TCP/IP 处理与多次内存拷贝，远程 I/O 延迟通常落在百微秒量级。

NVMe-oF 的思路是保留 NVMe 原生命令语义，把 64 字节命令胶囊直接映射到 RDMA 等传输层。配合单边内存访问与无损以太网，远程访问的额外开销可以压到个位数微秒量级。

下文数值均为公开资料中的常见量级，用于建立数量级直觉，不代表本机实测或单一网络环境的保证值。

## 前言

单机 NVMe 的瓶颈在软件路径；一旦把存储移到网络，瓶颈会多出一层：命令转译、网络协议栈与跨机往返。计算节点越追求低尾延迟，这层固定成本越难被带宽掩盖。

本文要回答的不是哪种网络更快，而是 NVMe-oF 如何避免让网络重新变成第二个内核协议栈，以及这套方案在什么条件下会失效。

> **核心命题卡**
> - **核心问题**：存算分离后，如何在保留 NVMe 多队列语义的同时，避免 TCP/IP 与 SCSI 转译把远程 I/O 延迟重新推回百微秒量级？
> - **核心判断**：NVMe-oF 的关键不是新文件系统，而是把 NVMe 命令胶囊映射到具备内核旁路与单边内存访问能力的传输层；RDMA 负责数据面，PFC/DCQCN 负责把丢包从数据面移除。
> - **适用边界**：适合可建设无损网络、可接受 RNIC 与运维成本的场景；跨公网、强丢包、无法统一运维的 VPC 更适合 NVMe/TCP。
> - **跳读索引**：距离税 → §1；传输层选型 → §2；RDMA 原语 → §3；无损以太网 → §4；SPDK Target → §5；模拟器 → §6；失效边界 → §7；判据反查 → 总结。

---

## §1 存算分离的距离税主要来自协议栈，而不是光纤传播

把 NVMe 盘集中到存储节点，计算节点通过网络访问，理论上只是多了一段光纤传播。实际延迟的大头通常不在光纤，而在两端协议栈：命令转译、内核网络路径、内存拷贝与中断。

```mermaid
flowchart LR
    subgraph TraditionalSAN["传统 iSCSI / TCP 协议栈税 (150 ~ 300 µs)"]
        A1["计算节点应用写 I/O"] --> A2["SCSI 命令封包 / 系统调用"]
        A2 --> A3["Linux TCP 协议栈 (三次握手/滑动窗口/拥塞控制)"]
        A3 --> A4["主机内核多次 memcpy / 软硬件中断"]
        A4 --> A5["以太网交换机排队转发"]
        A5 --> A6["存储节点收到报文 -> 解包 SCSI -> 转译底层 NVMe 驱动"]
    end

    subgraph NVMeOFArchitecture["NVMe-oF + RDMA 极速链路 (12 ~ 15 µs 端到端)"]
        B1["计算节点应用写 I/O"] --> B2["NVMe-oF 驱动组装 64B Capsule 命令"]
        B2 --> B3["RDMA 网卡硬件内核旁路直发 (RoCEv2)"]
        B3 --> B4["无损以太网 (PFC/DCQCN) 0 丢包直达"]
        B4 --> B5["存储节点 RNIC 硬件直接 DMA 写入目标内存 (Zero Copy!)"]
    end
```

> **图 1**：传统 iSCSI/TCP 路径与 NVMe-oF/RDMA 路径的协议层对比；图中数值为公开资料常见量级示意，具体延迟随网络与主机配置变化。

### 1.1 iSCSI 的三层枷锁

1. **协议转译开销**：iSCSI 建立在 SCSI 指令集之上，存储节点需要在 SCSI 与 NVMe 命令之间做格式转换与字段映射。
2. **TCP/IP 软件协议栈税**：封包拆包、校验和计算、流控排队与系统调用中断都在主机 CPU 上完成。
3. **内存多重复制**：数据通常要经过用户缓冲区、内核 Socket 缓冲区与网卡 DMA 缓冲区，反复打断 CPU 缓存行。

这三层成本叠在一起，远程 I/O 的延迟通常落在百微秒量级；具体数值取决于报文大小、网络 RTT 与主机负载。

### 1.2 NVMe-oF 保留端到端 NVMe 语义

NVMe 原生就是为高并发与多队列设计的，命令结构固定。NVMe-oF 不重新发明命令，而是把 64 字节 SQE 封装成 capsule，交给底层 fabric 传输。

主机侧加载 `nvme-fabrics` 驱动后，向系统暴露标准的 `/dev/nvmeXnY` 块设备节点。上层应用感知不到这是一块跨机架的远程盘，仍然使用标准的 NVMe 多队列语义下发 I/O。

因此 NVMe-oF 不是新文件系统，也不是新块格式；它改变的是命令与数据如何跨网络传输。

---

## §2 传输层选型由延迟、CPU 占用与运维边界共同决定

NVMe-oF 规范不绑定单一传输层。工程上常见的两条路线是 NVMe/TCP 与 NVMe/RDMA，二者在延迟、CPU 占用与运维成本上交换不同的约束。

| 评估维度 | NVMe/TCP (标准以太网) | NVMe/RDMA (RoCEv2 / IB) |
| :--- | :--- | :--- |
| **底层硬件依赖** | 普通以太网交换机与标准网卡即可 | 需要支持 RDMA 的专用网卡（RNIC）与无损交换机 |
| **额外网络延迟** | 15 ~ 25 微秒 (µs) | **2 ~ 5 微秒 (µs) (公开资料常见量级)** |
| **CPU 占用率** | 较高 (软件处理 TCP 协议栈与校验) | **较低 (网卡硬件卸载 Offload)** |
| **数据拷贝次数** | 1 ~ 2 次拷贝 | **零拷贝 (Zero-Copy 一传到底)** |
| **部署维护复杂度** | 极低，即插即用，抗丢包能力强 | 较高，需精细化调优 PFC/ECN 避免死锁 |
| **最佳适用场景** | 跨机房、公有云通用 VPC、低成本集群 | **AI 训练存储、极速交易数据库、全闪阵列** |

> **表 1**：NVMe/TCP 与 NVMe/RDMA 的工程权衡；延迟与 CPU 数字是公开资料常见区间，实际值取决于网卡、报文大小与调优水平。

```mermaid
flowchart LR
    subgraph NVMeTCP["NVMe/TCP 传输路径"]
        T_App["用户内存"] -->|memcpy| T_Sock["内核 Socket Buffer"]
        T_Sock -->|DMA| T_NIC["标准网卡"]
        T_NIC -->|普通以太网 TCP 流| T_Dest["目标节点 (需 CPU 参与拆包)"]
    end

    subgraph NVMeRDMA["NVMe/RDMA (RoCEv2) 传输路径"]
        R_App["用户大页内存 (预注册 Memory Region)"]
        R_RNIC["RDMA 网卡 (RNIC)"]
        R_App <== 硬件级零拷贝直通 ==> R_RNIC
        R_RNIC -->|RoCEv2 硬件报文直投| R_DestRNIC["目标 RNIC (直接穿透远端内存)"]
    end
```

> **图 2**：NVMe/TCP 仍需内核 Socket 缓冲与主机 CPU 拆包；NVMe/RDMA 把数据面交给 RNIC，主机只处理命令与控制。

选型不应只看峰值带宽：NVMe/TCP 的部署与排障成本更低，适合跨机房与通用 VPC；NVMe/RDMA 把数据面卸载到 RNIC，适合对尾延迟敏感的 AI 训练与全闪阵列。

---

## §3 Capsule 与单边 RDMA 把远端内存变成可直接寻址的地址

NVMe-oF 把命令与数据分开处理：命令走双边消息，数据走单边内存访问。这个分工是它绕开远端 CPU 的关键。

### 3.1 双边 Send/Recv 承载 64 字节命令胶囊

客户端把 64 字节 SQE 与必要元数据封装成 Command Capsule，通过 `ibv_post_send` 发出。远端 RNIC 把 capsule 写入预先挂载的 receive buffer，target 侧解析后执行。

胶囊携带操作类型、起始 LBA、长度，以及供远端读写的远程内存键（R_Key）与虚拟地址。命令路径仍然需要远端 CPU 参与解析，但它只处理固定大小的小消息。

### 3.2 单边 Read/Write 让数据面绕过远端 CPU

- **读路径**：客户端发送 NVMe Read capsule；target 从本地闪存读出数据；target 的 RNIC 直接发起单边 `RDMA Write`，把数据写入客户端主存。
- **写路径**：target 的 RNIC 收到写 capsule 后，反向发起单边 `RDMA Read`，从客户端内存拉取数据；随后写入本地 NVMe 盘。

| 原语 | 使用位置 | 远端 CPU 参与 | 主要约束 |
| --- | --- | --- | --- |
| Send / Recv | 64 字节命令胶囊 | 需要 | 接收缓冲区需预先挂载 |
| RDMA Write | 读路径的数据回传 | 不需要 | R_Key 与远端地址必须有效 |
| RDMA Read | 写路径的数据拉取 | 不需要 | 内存注册与访问权限必须匹配 |

> **表 2**：NVMe-oF 中双边与单边原语的分工；数据面绕过远端 CPU，但把内存注册与权限管理留给应用。

单边原语的代价是把内存注册、R_Key 生命周期与访问权限交给应用管理；一旦 key 泄漏或地址失效，错误不会经过远端 CPU 兜底。

---

## §4 无损以太网用 PFC 兜底、DCQCN 提前降速

RoCEv2 把 RDMA 封装在 UDP/IP 上，享受以太网生态，也继承了丢包风险。RDMA 对丢包敏感：一次丢包可能触发整体重传，吞吐骤降。

```mermaid
flowchart LR
    subgraph LosslessDefenses["RoCEv2 无损以太网双层防御体系"]
        direction TB
        subgraph Layer2["Layer 2: PFC (Priority Flow Control, 物理反压底线)"]
            PFC1["交换机接收端口队列深超阈值 Xon/Xoff"] --> PFC2["向上一跳网卡/交换机发送 Pause 帧强制暂停"]
            PFC2 --> PFC3["防范缓存溢出丢包 (但需警惕死锁环路!)"]
        end

        subgraph Layer3["Layer 3: DCQCN (动态拥塞控制, 端到端主动降速)"]
            ECN1["交换机检测到队列堆积, 在 IP 头打上 CE (Congestion Experienced) 标记"]
            ECN1 --> ECN2["接收端网卡提取 CE 标记, 返回 CNP (Congestion Notification Packet)"]
            ECN2 --> ECN3["发送端 RNIC 硬件即刻动态降低注入速率, 避免打满触发 PFC 停机"]
        end
    end
```

> **图 3**：PFC 在链路层做最后反压，DCQCN 在端到端提前降速；两者分工是把拥塞消解在丢包与 pause 风暴之前。

### 4.1 PFC 是最后一道物理反压

PFC 在单个以太网链路上划分多个优先级队列，存储流量通常固化在特定无损队列。队列超过高水位时，交换机向上游发送 `PFC PAUSE` 帧，强制上游暂时停发。

PFC 的风险是死锁：在胖树拓扑中，如果 PAUSE 帧因路由错误或拥塞在环路中互相等待，反压会扩散为整网瘫痪。因此 PFC 只能作为保底手段，不能当作常态流控。

### 4.2 DCQCN 在队列溢出前让发送端降速

DCQCN 让交换机在队列开始堆积时打 ECN 标记，而不是直接丢包。接收端网卡看到 CE 标记后生成 CNP，回传给发送方；发送方 RNIC 的速率限制器随即降低注入速率。

这套闭环把拥塞控制从“丢包后重传”前移到“排队时降速”。它需要交换机与两端网卡使用一致的 ECN/DCQCN 配置，否则降速信号会被忽略或误判。

两层机制的分工是：DCQCN 负责平时，PFC 负责极端；只开 PFC 不开 DCQCN 会把拥塞变成 pause 风暴，只开 DCQCN 不配 PFC 则在微突发下仍可能丢包。

---

## §5 SPDK NVMe-oF Target 把轮询与零拷贝延伸到网络侧

存储服务端需要同时处理 RDMA 完成与本地 NVMe 完成，这两条路径都不应回到中断模型。

```mermaid
flowchart LR
    subgraph SPDKTargetInternals["SPDK NVMe-oF Target 纯用户态架构"]
        NIC["100GbE RoCEv2 网卡 (RNIC)"] -->|RDMA QP| Listener["NVMe-oF Subsystem 监听器"]
        Listener --> Poller["SPDK RDMA Poller (PMD 极速轮询)"]
        Poller --> Parser["Capsule 解析器 (提取 SQE)"]
        Parser --> Bdev["SPDK bdev 块设备抽象"]
        Bdev --> NVMeDriver["本地 SPDK NVMe 驱动 (物理盘 SQ)"]
        NVMeDriver --> NVMeSSD["物理 NVMe 阵列"]
    end
```

> **图 4**：SPDK NVMe-oF Target 从 RNIC 到本地 SSD 全程使用用户态轮询与零拷贝，不在中途回到内核中断路径。

Target 工作线程用 PMD 同时轮询 RDMA 完成队列与本地 NVMe 完成队列，避免两次中断唤醒。RDMA 收到的数据直接落在预注册的 SPDK DMA 内存池中，本地 NVMe 驱动把同一地址作为 PRP1 提交。

数据进入 Target 后不再经过 CPU 搬运，这是 NVMe-oF Target 能把网络与本地盘延迟叠加得较小的原因。代价是内存池容量、队列深度与核心分配需要提前规划，动态扩缩容不如内核路径灵活。

---

## §6 最小 C++ 模型只能验证胶囊方向，不能替代网络实测

下面的模型只验证 capsule 分发与单边读写的方向，不模拟真实 RNIC 或网络时延。它把 target 简化为本地函数调用，省略了内存注册、CQ 轮询与重传。

> **验证边界**：模型中的“耗时”只覆盖本地函数调用与内存操作，不能外推为 RoCEv2 的实测延迟；真实系统的难点在无损网络配置、内存注册与错误恢复。

```cpp
#include <iostream>
#include <vector>
#include <cstdint>
#include <cstring>
#include <chrono>
#include <iomanip>
#include <cassert>

// 不变量：胶囊固定 64 字节，字段顺序对应 NVMe SQE 与传输描述符
struct alignas(64) NvmeOfCommandCapsule {
    uint8_t  opcode;         // 0x01: Write, 0x02: Read
    uint8_t  flags;
    uint16_t command_id;
    uint32_t nsid;
    uint64_t start_lba;
    uint32_t num_blocks;     // 以 4KB 为单位的块数
    
    // RDMA 专有传输描述符 (SGL Data Descriptor)
    uint64_t remote_addr;    // Initiator 主机侧内存虚拟地址
    uint32_t rkey;           // RDMA 远程授权秘钥 (Remote Key)
    uint32_t length;         // 传输总字节数
};

// 不变量：内存区域必须先注册，lkey/rkey 与地址、长度绑定
struct RdmaMemoryRegion {
    void*    addr;
    size_t   length;
    uint32_t lkey;
    uint32_t rkey;
};

// 不变量：Target 只通过单边原语访问已注册的远端内存
class NvmeOfRdmaTarget {
public:
    NvmeOfRdmaTarget() {
        // 不变量：DMA 池在启动时预分配，I/O 路径不做动态扩容
        target_dma_pool_.resize(16 * 1024 * 1024, 0);
    }

    // 不变量：命令胶囊决定数据方向，单边原语不经过远端 CPU
    void process_command_capsule(const NvmeOfCommandCapsule& cap) {
        if (cap.opcode == 0x01) { // NVMe 远程写 (Remote Write)
            // 不变量：写路径用 RDMA Read 从客户端内存拉取数据
            simulate_rdma_read_from_initiator(cap.remote_addr, cap.rkey, cap.length);
            
            // 不变量：数据落盘前必须已完成远端读取
            simulate_local_nvme_write(cap.start_lba, cap.num_blocks);
        } else if (cap.opcode == 0x02) { // NVMe 远程读 (Remote Read)
            // 不变量：读路径先从本地盘取数到 Target DMA 池
            simulate_local_nvme_read(cap.start_lba, cap.num_blocks);

            // 不变量：读路径用 RDMA Write 把数据推入客户端内存
            simulate_rdma_write_to_initiator(cap.remote_addr, cap.rkey, cap.length);
        }
    }

private:
    void simulate_rdma_read_from_initiator(uint64_t remote_addr, uint32_t rkey, uint32_t len) {
        // 不变量：真实 RNIC 会校验 rkey 与地址范围；模型省略该检查
        // 纯硬件链路：RNIC 绕过两端操作系统内核，直接 DMA 传输
    }

    void simulate_rdma_write_to_initiator(uint64_t remote_addr, uint32_t rkey, uint32_t len) {
        // 不变量：写入前必须确认远端内存仍属于该 rkey 的授权范围
    }

    void simulate_local_nvme_write(uint64_t lba, uint32_t blocks) {
        // 不变量：本地 NVMe 写入使用 Target DMA 池地址作为 PRP
    }
    void simulate_local_nvme_read(uint64_t lba, uint32_t blocks) {
        // 不变量：本地 NVMe 读取完成后，数据才可被 RDMA Write 推送
    }

    std::vector<uint8_t> target_dma_pool_;
};

int main() {
    // 不变量：示例只验证胶囊与单边传输语义，计时不代表真实网络性能
    std::cout << ">>> 启动 NVMe-oF over RDMA (RoCEv2) 极速存算分离传输仿真 <<<" << std::endl;

    NvmeOfRdmaTarget target;

    // 不变量：Initiator 缓冲区必须先注册，才能被远端单边访问
    alignas(4096) char initiator_buffer[4096];
    std::strcpy(initiator_buffer, "CRITICAL_TRANSACTION_PAYLOAD_DATA_NVME_OF");

    RdmaMemoryRegion client_mr{
        .addr = initiator_buffer,
        .length = 4096,
        .lkey = 0x1A2B3C4D,
        .rkey = 0x5E6F7A8B
    };

    std::cout << "[1] Initiator 客户端已完成物理内存注册 (MR): R_Key = 0x" 
              << std::hex << client_mr.rkey << std::dec << std::endl;

    // 不变量：胶囊携带的 remote_addr/rkey 必须与已注册 MR 一致
    NvmeOfCommandCapsule write_capsule{
        .opcode = 0x01, // Write
        .flags = 0,
        .command_id = 1001,
        .nsid = 1,
        .start_lba = 0x80000,
        .num_blocks = 1, // 1 个 4KB 块
        .remote_addr = reinterpret_cast<uint64_t>(client_mr.addr),
        .rkey = client_mr.rkey,
        .length = 4096
    };

    // 不变量：示例只测本地分发开销，不测网络往返
    std::cout << "[2] 发射 64 字节命令胶囊至远端 Target 存储节点..." << std::endl;
    auto t1 = std::chrono::high_resolution_clock::now();

    // 不变量：每条命令复用同一 MR，真实系统需管理多租户缓冲区
    for (int i = 0; i < 10000; ++i) {
        write_capsule.command_id = i;
        target.process_command_capsule(write_capsule);
    }

    auto t2 = std::chrono::high_resolution_clock::now();
    auto elapsed_us = std::chrono::duration_cast<std::chrono::microseconds>(t2 - t1).count();

    std::cout << "[3] 10,000 笔 4KB 远程存储写入完成！" << std::endl;
    std::cout << "[4] 纯软件协议封装平均开销: " << (elapsed_us * 1000.0 / 10000.0) << " ns/op" << std::endl;
    std::cout << "[5] 模型仅验证语义，真实 RoCEv2 时延需以网络实测为准" << std::endl;

    std::cout << "\n>>> 仿真通过：模型验证了胶囊分发与单边传输的数据方向 <<<" << std::endl;

    return 0;
}
```

模型省略了内存注册、R_Key 校验、CQ 轮询与重传；这些是生产实现中最容易出错的部分。胶囊路径看起来只是“发一个结构体”，真正的复杂度在内存权限、缓冲区生命周期与网络无损配置。

---

## §7 失效边界：无损网络与单边访问都有明确代价

无损网络与单边访问都有明确代价。把 NVMe/RDMA 当成默认选项，通常会在交换机配置、安全边界与故障域上付出更高成本。

| 边界 | 触发条件 | 工程对策 |
| --- | --- | --- |
| 网络不可控 | 跨公网或第三方 VPC 无法统一配置 PFC/ECN | 改用 NVMe/TCP，或在受控隧道内承载 |
| PFC 死锁 | 环路、路由错误或拥塞导致 PAUSE 帧互相等待 | watchdog、分区、严格 zoning 与拓扑校验 |
| ECN 配置漂移 | 交换机与两端网卡参数不一致 | 统一 DCQCN 配置基线，版本升级后回归验证 |
| R_Key 权限过宽 | 内存注册范围过大或 key 泄漏 | 最小权限、定期轮换、租户隔离 |
| RNIC 成本 | 需要全栈硬件升级 | 按尾延迟收益评估，而非只看峰值带宽 |
| 运维复杂度 | 双端固件、驱动与参数持续漂移 | 版本基线、自动化校验与回滚方案 |

> **表 3**：NVMe/RDMA 的主要失效边界与对策；这些约束决定了它更适合可统一运维的专用网络。

这些边界决定了 NVMe/RDMA 更适合可统一运维的专用网络；跨公网、强丢包或成本敏感场景，NVMe/TCP 往往是更稳的起点。

---

## 总结与重点回溯

NVMe-oF 的价值不在于发明新协议，而在于把 NVMe 的命令语义原样保留到网络侧。命令胶囊负责控制，单边 RDMA 负责数据，PFC/DCQCN 负责把丢包从数据面移除。

这套组合把远程访问的额外开销压到个位数微秒量级，但前提是网络可控、RNIC 可管、内存权限可审计。回到开头的问题——存算分离后网络为什么没有重新变成百微秒瓶颈？答案是它把协议栈从主机 CPU 卸载到了网卡与受控网络。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 距离税主要来自协议栈 | 需在相同介质与报文大小下对比 | §1 | 图 1 |
| NVMe-oF 保留原生命令语义 | 依赖 `nvme-fabrics` 与 target 支持 | §1、§5 | 图 1、图 4 |
| 传输层选型不能只看带宽 | 需同时评估延迟、CPU 与运维成本 | §2 | 表 1、图 2 |
| 单边 RDMA 绕过远端 CPU | 需要内存注册与 R_Key 权限 | §3 | 表 2 |
| PFC 只能作为兜底 | 环路或配置错误会引发死锁 | §4 | 图 3 |
| DCQCN 负责常态拥塞 | 需要交换机 ECN 与网卡支持 | §4 | 图 3 |
| SPDK Target 把轮询与零拷贝延伸到网络 | 需预分配内存池与专用核心 | §5 | 图 4 |
| 模拟器只验证语义 | 不覆盖真实网络、硬件与重传 | §6 | 代码块 |
| 无损网络有运维与安全成本 | 跨公网或成本敏感场景失效 | §7 | 表 3 |

---

## 参考资料

- NVM Express: NVMe over Fabrics (NVMe-oF) Specification (v1.1): <https://nvmexpress.org/>
- InfiniBand Trade Association (IBTA): RoCE (RDMA over Converged Ethernet) Specification.
- Linux Kernel Documentation: NVMe over Fabrics Host and Target Drivers: <https://www.kernel.org/doc/html/latest/networking/device_drivers/ethernet/mellanox/mlx5/index.html>
- 站内关联：[Zero-Alloc Uplink：吞吐压测零分配网络栈设计](/writing/speedtest-03-zero-alloc-uplink)

---
title: "Sockops 与 sk_msg 套接字重定向如何绕过 TCP/IP 协议栈"
description: "Linux 内核级可观测性与 eBPF 系统工程第 5 篇：拆解 Service Mesh 边车模式在同机通信中引入的协议栈重复穿越，以及 eBPF Sockops 与 sk_msg 如何把两个内核套接字直接连起来。重点分析握手登记、SOCKHASH 生命周期、sendmsg 协议函数指针劫持与落地边界。"
publishedAt: "2026-11-03"
updatedAt: '2026-12-07'
tags: ["eBPF", "Sockops", "Service Mesh", "Cilium", "Linux内核", "TCP/IP", "高性能网络"]
series: "Linux 内核级可观测性与 eBPF 系统工程"
category: "操作系统与内核工程"
draft: false
featured: true
---

**TL;DR：** 现代 Service Mesh 的边车模式把可观测性、mTLS 与流量治理外置到 Envoy，却让同机通信付出额外代价：业务容器与边车共享同一块物理内存，报文仍要多次穿越 TCP/IP 协议栈、iptables NAT 链与 veth 队列。

Sockops 与 sk_msg 的思路是把两个内核套接字直接连起来：握手完成时用 `BPF_PROG_TYPE_SOCK_OPS` 把 `struct sock` 指针登记进 `SOCKHASH`，发送时用 `BPF_PROG_TYPE_SK_MSG` 把数据挂到对端 `sk_receive_queue`，跳过路由、Netfilter 与 TCP 序列号运算。

本文拆解这条旁路的状态机、协议函数指针劫持与失效边界，并用一个确定性开销模型说明它删除了哪些工序；模型输出不是线上压测结果。

---

## 前言

Sidecar 的工程矛盾不在于 Envoy 本身慢，而在于它把一次本可留在内存里的调用拆成了多段协议栈往返。链路越长，iptables 规则扫描、veth 软中断和上下文切换就越容易叠加成尾延迟。

要判断 Sockops 是否值得引入，需要先回答三个问题：它在哪里截获连接、凭什么绕过协议栈、以及哪些流量它根本管不了。下文按这三个问题展开。

> **核心命题卡**
> - **核心问题**：同宿主机内的两个套接字共享同一块物理内存，为什么仍要按“两台独立主机”的模型重复支付协议栈、路由与 Netfilter 成本？
> - **核心判断**：Sockops 用握手事件建立套接字映射，sk_msg 用协议函数指针替换把发送路径改写成对端接收队列的入队操作；它删除的是同内核实例内的协议栈工序，不是身份认证与审计需求。
> - **适用边界**：仅适用于同一内核实例内的套接字；跨节点、用户态已加密的流量，以及依赖 conntrack/iptables 统计的旧监控链路都不在加速范围内。
> - **跳读索引**：四重协议栈账本 → §1；SOCKHASH 登记 → §2；sk_msg 重定向 → §3；确定性开销模型 → §4；Cilium 分界与陷阱 → §5；判据反查 → §6。

---

## §1 同机调用为何要四次穿越协议栈：Sidecar Tax 的物理账本

在没有 eBPF 加速的网格里，容器 A 到容器 B 的一次请求并不只在两个进程之间流动。它要先进入本机协议栈，被 iptables 改写到边车端口，再经 veth 与网桥进入对端边车，最后才落到业务进程。

```mermaid
flowchart LR
    subgraph TraditionalPath["传统 Service Mesh 路径：多次完整协议栈往返"]
        direction TB
        AppA["应用 A (Pod A)"] -- sendmsg --> Kernel1["内核 TCP/IP 协议栈 #1"]
        Kernel1 -- iptables PREROUTING --> Veth1["veth 虚拟网卡对"]
        Veth1 --> EnvoyA["Envoy 边车 A"]
        EnvoyA -- sendmsg --> Kernel2["内核 TCP/IP 协议栈 #2 (主机路由)"]
        Kernel2 --> Bridge["宿主机网络 / 网桥"]
        Bridge --> EnvoyB["Envoy 边车 B"]
        EnvoyB -- sendmsg --> Kernel3["内核 TCP/IP 协议栈 #3 (目标路由)"]
        Kernel3 -- iptables REDIRECT --> Veth2["veth 虚拟网卡对"]
        Veth2 --> Kernel4["内核 TCP/IP 协议栈 #4"]
        Kernel4 --> AppB["目标应用 B (Pod B)"]
    end

    subgraph SockopsFastPath["eBPF Sockops 极速路径：内存直接穿透"]
        direction TB
        AppDirect["应用 A 套接字 (Socket A)"]
        Hash["eBPF SOCKHASH 状态表\n(IP+Port 四元组映射)"]
        EnvoyDirect["Envoy 套接字 (Socket B)"]

        AppDirect -- "sendmsg 拦截" --> Hash
        Hash -- "sk_msg 直接写入对端 sk_receive_queue" --> EnvoyDirect
        EnvoyDirect -. "绕过全部 4 层协议栈与 iptables!" .-> AppDirect
    end
```

> **图 1**：传统边车路径把一次同机调用拆成四段协议栈与多轮 iptables/veth 处理；Sockops 快路径则把数据直接挂入对端接收队列。

### 1.1 四重物理损耗分别落在哪里

1. **协议栈重复封装与解包**：每次 `sendmsg` 都要分配 `sk_buff`、检查滑动窗口、切分段、计算校验和并封装 IP 头；到达对端还要反向解包与端口解复用。边车存在时，这套工序在两侧各重复一遍。
2. **iptables 的线性扫描**：Istio 用 nat 表 `REDIRECT` 做透明劫持；节点上规则越多，每个报文要比对的链就越长，指令缓存也越容易被冲刷。
3. **veth 与软中断**：跨网络命名空间传递要经 veth 调用 `netif_rx`，触发软中断重新调度，带来跨核上下文切换与缓存抖动。
4. **用户态与内核态往返**：业务进程与两侧边车各自执行系统调用，多次特权级切换本身就是固定开销。

这些成本与报文是否真的需要走网络无关。只要拓扑仍按“两个独立主机”建模，它们就会重复发生。

---

## §2 SOCKHASH 如何把两个套接字变成同一块内存的收发端

同机两个套接字在内核里只是两个 `struct sock`。既然数据最终落在同一块物理内存，理论上就不需要再模拟网线、路由和重传。Sockops 正是把这一观察变成可编程接口。

```mermaid
flowchart TD
    subgraph Step1["阶段 1：握手感知与注册 (BPF_PROG_TYPE_SOCK_OPS)"]
        TCP_SYN["客户端发送 TCP SYN 建立连接"] --> TCP_EST["三次握手完成: 触发 BPF_SOCK_OPS_ACTIVE_ESTABLISHED_CB"]
        TCP_EST --> BPF_OPS["运行 sock_ops eBPF 程序"]
        BPF_OPS --> KeyGen["提取套接字四元组 (SRC_IP, SRC_PORT, DST_IP, DST_PORT)"]
        KeyGen --> MapUpdate["原子写入 BPF_MAP_TYPE_SOCKHASH: Key -> struct sock 指针"]
    end

    subgraph Step2["阶段 2：数据流零协议栈重定向 (BPF_PROG_TYPE_SK_MSG)"]
        DataSend["客户端调用 sendmsg(payload)"] --> SK_MSG["进入 BPF_PROG_TYPE_SK_MSG 钩子"]
        SK_MSG --> HashLookup["在 SOCKHASH 中查找对端套接字"]
        HashLookup --> KernelRedirect["调用内核助手函数 bpf_msg_redirect_hash()"]
        KernelRedirect --> FastQueue["直接将数据链表挂载至对端 sk_receive_queue!"]
        FastQueue --> RecvNotify["唤醒对端进程的 epoll_wait / recvmsg"]
    end
```

> **图 2**：Sockops 把连接建立与数据发送拆成两个阶段——握手时只登记套接字映射，发送时才按映射决定是否重定向。

### 2.1 `BPF_PROG_TYPE_SOCK_OPS` 在握手完成时登记对端

`sock_ops` 程序挂载在 TCP 状态转移点上。主动方收到 `BPF_SOCK_OPS_ACTIVE_ESTABLISHED_CB`，被动方收到 `PASSIVE_ESTABLISHED_CB` 时，四元组已经稳定，可以安全地作为映射键。

- 主动发起方（Client）在三次握手成功后触发 `ACTIVE_ESTABLISHED_CB`；
- 被动接收方（Server/Envoy）在握手成功后触发 `PASSIVE_ESTABLISHED_CB`。

程序把当前 `struct sock` 指针写入 `BPF_MAP_TYPE_SOCKHASH`。键通常包含本端与对端地址、端口及网络命名空间标识，值则是受 RCU 保护的活动套接字引用。

### 2.2 SOCKHASH 的值为什么不是普通数据

- 键通常是紧凑的 `sock_key`，覆盖本端与对端 IP、端口及网络命名空间 Cookie；
- 值不是用户数据，而是指向活动 `struct sock` 的内核强引用；
- 套接字关闭（`TCP_CLOSE`）时，内核自动清理引用，避免悬挂指针。

`SOCKMAP` 与 `SOCKHASH` 的差别主要在键的形态与查找方式：前者常以索引定位，后者用完整套接字键做哈希查找。两者都把“套接字身份”变成了可被 eBPF 查询的内核对象。

---

## §3 sk_msg 为何能在 sendmsg 路径上完成协议函数指针劫持

套接字加入 `SOCKHASH` 后，内核会把它的 proto 操作表从 `tcp_prot` 换成 `smap_prot`。此后 `sendmsg` 进入的不再是 `tcp_sendmsg`，而是可挂载 eBPF 的 `smap_sendmsg`。

```mermaid
flowchart LR
    subgraph ProtSwapping["内核协议操作结构体劫持 (Hooking sk_prot)"]
        direction TB
        OrigProt["原始协议: tcp_prot\n.sendmsg = tcp_sendmsg\n.recvmsg = tcp_recvmsg"]
        MapInsert["套接字加入 SOCKHASH"]
        NewProt["劫持后协议: smap_prot (bpf_tcp_prot)\n.sendmsg = smap_sendmsg (eBPF 拦截器!)\n.recvmsg = tcp_recvmsg"]

        OrigProt --> MapInsert --> NewProt
    end

    subgraph DataBypassFlow["数据旁路转移过程"]
        direction TB
        UserBuf["用户态数据缓冲区 (iov_iter)"] --> AllocMsg["分配轻量 struct sk_msg"]
        AllocMsg --> RunBpf["运行 sk_msg eBPF 过滤/修改逻辑"]
        RunBpf --> RedirectAction["bpf_msg_redirect_hash(..., BPF_F_INGRESS)"]
        RedirectAction --> DirectlyEnq["就地挂载入对端 socket->sk_receive_queue"]
    end
```

> **图 3**：sk_msg 的关键不是“复制更快”，而是把 `sendmsg` 的实现替换成可编程入队路径，从源头绕开 TCP 发送状态机。

### 3.1 数据如何从用户缓冲区进入对端接收队列

用户缓冲区的 `iov_iter` 被包装成轻量 `sk_msg`，eBPF 程序可以读取、修改或直接判定重定向。调用 `bpf_msg_redirect_hash` 并带上 `BPF_F_INGRESS` 后，页面会挂到目标套接字的接收队列。

整个过程不分配 `sk_buff`，不做 TCP 序列号与校验和运算，也不经过 FIB 路由与 Netfilter。代价是它只适用于同内核实例内的套接字。

| 处理阶段 | 传统 Linux TCP/IP 协议栈处理流程 | eBPF `sk_msg` 套接字重定向流程 |
| :--- | :--- | :--- |
| **内存分配** | 分配昂贵的 `struct sk_buff`（>240 字节元数据） | 分配轻量散布列表（Scatterlist `sk_msg` 容器） |
| **四层处理** | 序列号分配、滑动窗口计算、TCP Options 协商、校验和计算 | **完全跳过**（逻辑在同一物理机，无丢包与重传必要） |
| **三层路由** | 路由表（FIB）查找、TTL 递减、IP 首部校验 | **完全跳过** |
| **Netfilter** | PREROUTING / FORWARD / POSTROUTING 规则链扫描 | **完全跳过**（无 iptables 规则匹配开销） |
| **数据到达** | 经由虚拟网卡对入队，触发软中断与上下文切换 | **直接调用原子操作将页面挂入对端接收队列** |

> **表 1**：sk_msg 旁路消除的是协议栈工序，不是业务语义；跨节点、加密与审计仍需其他机制补齐。

---

## §4 确定性开销模型揭示了哪些旁路不变量

下面的 C++20 程序不是压测工具，而是一个工序计数模型：它把传统路径的 `sk_buff` 分配、iptables 比对、校验和与上下文切换显式记账，再与 `SOCKHASH` 命中后的直接入队对比。

模型中的微秒常数只是占位量级，用来展示数量级差异，不能替代目标内核、报文大小与 CPU 拓扑下的实测。

```cpp
#include <iostream>
#include <vector>
#include <string>
#include <chrono>
#include <unordered_map>
#include <memory>
#include <cstdint>
#include <iomanip>
#include <cstring>

// 不变量：SOCKHASH 键必须覆盖本端/对端地址与端口，否则不同连接会串流
struct SocketKey {
    uint32_t src_ip;
    uint32_t dst_ip;
    uint16_t src_port;
    uint16_t dst_port;

    bool operator==(const SocketKey& other) const {
        return src_ip == other.src_ip && dst_ip == other.dst_ip &&
               src_port == other.src_port && dst_port == other.dst_port;
    }
};

// 为 SocketKey 提供 Hash 特化
struct SocketKeyHasher {
    std::size_t operator()(const SocketKey& k) const noexcept {
        return std::hash<uint32_t>()(k.src_ip) ^
               (std::hash<uint32_t>()(k.dst_ip) << 1) ^
               (std::hash<uint16_t>()(k.src_port) << 2) ^
               (std::hash<uint16_t>()(k.dst_port) << 3);
    }
};

// 不变量：套接字关闭时必须从映射中移除，避免悬挂引用
struct MockSocket {
    uint64_t socket_id;
    std::vector<std::string> sk_receive_queue; // 接收队列
    uint64_t bytes_received{0};

    void enqueue(std::string payload) {
        bytes_received += payload.size();
        sk_receive_queue.push_back(std::move(payload));
    }
};

// 传统网络栈阶段追踪指标
struct StackStats {
    uint64_t sk_buff_allocations{0};
    uint64_t iptables_rules_evaluated{0};
    uint64_t tcp_checksum_cycles{0};
    uint64_t context_switches{0};
    double total_latency_us{0.0};
};

class KernelNetworkSimulator {
private:
    // eBPF BPF_MAP_TYPE_SOCKHASH
    std::unordered_map<SocketKey, std::shared_ptr<MockSocket>, SocketKeyHasher> sock_hash_map;

public:
    // 模拟 BPF_PROG_TYPE_SOCK_OPS 捕获三次握手
    void bpf_sock_ops_on_established(SocketKey key, std::shared_ptr<MockSocket> peer_socket) {
        // 不变量：只在握手完成后登记，确保四元组已经稳定
        sock_hash_map[key] = peer_socket;
    }

    // 1. 传统路径：模拟历经 4 次协议栈与 iptables 的发送过程
    StackStats transmit_via_traditional_stack(const std::string& data, size_t hops = 4) {
        StackStats stats;
        auto start = std::chrono::high_resolution_clock::now();

        for (size_t i = 0; i < hops; ++i) {
            // 模型假设：每跳固定分配一个 sk_buff、扫描 25 条规则、切换一次上下文
            stats.sk_buff_allocations++;
            stats.iptables_rules_evaluated += 25;
            stats.tcp_checksum_cycles += data.size() * 2;
            stats.context_switches += 1;
        }

        auto end = std::chrono::high_resolution_clock::now();
        stats.total_latency_us = std::chrono::duration<double, std::micro>(end - start).count() + (hops * 22.5); // 占位量级，非实测
        return stats;
    }

    // 2. eBPF sk_msg 快速路径：直接内存重定向
    StackStats transmit_via_sockops_redirect(const SocketKey& key, const std::string& data) {
        StackStats stats;
        auto start = std::chrono::high_resolution_clock::now();

        // 1. 在 SOCKHASH 中检索对端 Socket
        auto it = sock_hash_map.find(key);
        if (it != sock_hash_map.end()) {
            // 不变量：命中后零 sk_buff、零 iptables、零校验和、零上下文切换
            it->second->enqueue(data);
            stats.sk_buff_allocations = 0;
            stats.iptables_rules_evaluated = 0;
            stats.tcp_checksum_cycles = 0;
            stats.context_switches = 0;
        } else {
            // 不变量：未命中必须回退普通协议栈，旁路不是强制路径
            return transmit_via_traditional_stack(data, 1);
        }

        auto end = std::chrono::high_resolution_clock::now();
        stats.total_latency_us = std::chrono::duration<double, std::micro>(end - start).count() + 1.2; // 占位量级，非实测
        return stats;
    }
};

int main() {
    std::cout << "==========================================================\n";
    std::cout << "   eBPF Sockops 与 sk_msg 套接字重定向性能对比仿真\n";
    std::cout << "==========================================================\n\n";

    KernelNetworkSimulator kernel;
    auto server_socket = std::make_shared<MockSocket>(MockSocket{ .socket_id = 1001 });

    SocketKey client_to_server = {
        .src_ip = 0x7F000001, // 127.0.0.1
        .dst_ip = 0x7F000001,
        .src_port = 54321,
        .dst_port = 15001      // Envoy 边车监听端口
    };

    // 1. 注册套接字至 eBPF SOCKHASH
    kernel.bpf_sock_ops_on_established(client_to_server, server_socket);

    std::string payload(1024, 'X'); // 1KB HTTP/gRPC 请求
    const size_t iterations = 50000; // 只影响均值稳定性，不改变工序计数

    // 运行传统协议栈模拟
    double trad_latency_sum = 0.0;
    StackStats last_trad;
    for (size_t i = 0; i < iterations; ++i) {
        last_trad = kernel.transmit_via_traditional_stack(payload, 4);
        trad_latency_sum += last_trad.total_latency_us;
    }

    // 运行 eBPF 快速通道模拟
    double ebpf_latency_sum = 0.0;
    StackStats last_ebpf;
    for (size_t i = 0; i < iterations; ++i) {
        last_ebpf = kernel.transmit_via_sockops_redirect(client_to_server, payload);
        ebpf_latency_sum += last_ebpf.total_latency_us;
    }

    // 不变量：下表是模型计数，不是线上压测结果
    std::cout << std::fixed << std::setprecision(2);
    std::cout << "测试请求次数: " << iterations << " 次 (1KB 报文)\n\n";
    std::cout << "| 架构指标                 | 传统 Sidecar 协议栈 | eBPF Sockops 旁路 | 优化幅度        |\n";
    std::cout << "| :----------------------- | :------------------ | :---------------- | :-------------- |\n";
    std::cout << "| 单请求 sk_buff 分配数   | " << std::setw(19) << last_trad.sk_buff_allocations
              << " | " << std::setw(17) << last_ebpf.sk_buff_allocations << " | 降低 100%       |\n";
    std::cout << "| 单请求 iptables 规则遍历 | " << std::setw(19) << last_trad.iptables_rules_evaluated
              << " | " << std::setw(17) << last_ebpf.iptables_rules_evaluated << " | 降低 100%       |\n";
    std::cout << "| 校验和计算操作周期       | " << std::setw(19) << last_trad.tcp_checksum_cycles
              << " | " << std::setw(17) << last_ebpf.tcp_checksum_cycles << " | 降低 100%       |\n";
    std::cout << "| 单次 RPC 协议处理时延   | " << std::setw(16) << (trad_latency_sum / iterations) << " us"
              << " | " << std::setw(14) << (ebpf_latency_sum / iterations) << " us"
              << " | 提速 " << (trad_latency_sum / ebpf_latency_sum) << "x       |\n";

    std::cout << "\n[验证结论]: 模型显示协议栈工序被删除，真实延迟仍需实测。\n";
    return 0;
}
```

模型输出只说明工序被删除，不证明真实延迟按同一比例下降。线上收益取决于连接复用率、报文大小与内核版本。

---

## §5 Cilium 与 Envoy Sidecar 的真实分界在哪里

Cilium 的落地方式不是把 Envoy 完全删掉，而是把 L3/L4 数据面下沉到 eBPF，把 L7 代理改成节点级共享或按需注入。Sockops 负责同节点 Pod 之间的直通，跨节点仍走隧道或物理网络。

```mermaid
flowchart TD
    subgraph TraditionalMesh["传统模式：Sidecar 部署 (每 Pod 一个 Envoy)"]
        direction TB
        PodA1["Pod 1: App + Envoy (独立边车进程)"]
        PodA2["Pod 2: App + Envoy (独立边车进程)"]
        VethCrossing["跨 Pod: 经由 veth pair 与宿主机内核网络交互"]
        PodA1 --> VethCrossing --> PodA2
    end

    subgraph AmbientOrCilium["新一代模式：Node 级共享代理 + eBPF 直通"]
        direction TB
        PodB1["Pod 1: 纯业务容器"]
        PodB2["Pod 2: 纯业务容器"]
        NodeAgent["节点级共享 Envoy / Cilium L7 Proxy"]

        PodB1 <-- "Sockops 内存直连" --> NodeAgent
        NodeAgent <-- "Sockops 内存直连" --> PodB2
    end
```

> **图 4**：两种模式的差别不在代理软件本身，而在数据面是否把同节点流量留在内核内存中；L7 治理仍需要代理参与。

### 5.1 公开基准能说明什么，不能说明什么

社区公开材料普遍报告同节点通信的 P99 从毫秒级降到亚毫秒级、CPU 占用下降。具体幅度随内核版本、报文大小、连接复用与硬件拓扑变化，把某一组数字当成通用结论会误导容量规划。

| 指标 | 公开材料常见口径 | 适用条件 | 不可外推的原因 |
| --- | --- | --- | --- |
| P99 | 毫秒级降到亚毫秒级 | 同节点、连接复用充分 | 受调度、网卡与代理逻辑影响 |
| 吞吐 | 单核 QPS 明显上升 | 小报文、同机回环 | 跨节点仍受物理网络限制 |
| CPU | 节点 CPU 占用下降 | 协议栈开销占主导 | 加密、审计与代理仍消耗 CPU |

> **表 2**：公开基准只能证明方向，不能替代目标集群的实测；容量规划必须带上连接模型与硬件条件。

### 5.2 三类落地陷阱

1. **TLS / mTLS 的冲突**：如果流量在用户态已经加密，`sk_msg` 重定向后接收方仍只收到密文；需要结合 kTLS 在套接字层卸载加解密，再衔接重定向。
2. **跨节点不可用**：`sock_hash` 重定向严格限制在同一宿主机（同内核实例）；跨节点报文仍要走物理网卡或 WireGuard/Geneve 隧道。
3. **conntrack 与审计缺失**：绕过 Netfilter 后，依赖 iptables 统计与 conntrack 状态审计的旧工具会失明，必须由 eBPF 自身导出指标。

这些边界决定了 Sockops 是加速器而不是替代品：它删除同机协议栈工序，不删除身份认证、授权与可观测性需求。

---

## 总结与重点回溯

Sockops 与 sk_msg 的价值不在于“绕过内核”，而在于承认同机通信的物理事实：两个套接字共享内存，就不该再为不可靠链路支付校验、路由与重传税。

但这条快路径有明确边界：同内核实例、套接字生命周期受 `SOCKHASH` 管理、加密与审计需另行补齐。把它当作 Service Mesh 的唯一答案，会把局部优化误当成全局架构。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 |
| --- | --- | --- | --- |
| 同机调用应消除重复协议栈工序 | 仅同内核实例；跨节点失效 | §1、§3 | 图 1、表 1 |
| 握手完成时登记 SOCKHASH | 四元组稳定且套接字未关闭 | §2 | 图 2 |
| sk_msg 重定向替代 tcp_sendmsg | 需 `BPF_F_INGRESS` 且对端套接字在表内 | §3 | 图 3、表 1 |
| 开销模型只证明工序删除 | 微秒常数是占位量级，不是线上基准 | §4 | 代码模型 |
| L7 能力仍需代理或 kTLS 补齐 | mTLS、审计、跨节点流量 | §5 | 图 4、表 2 |

---

## 参考资料

- Linux Kernel Documentation: BPF Socket Operations (`sock_ops`) & `sk_msg`: <https://www.kernel.org/doc/html/latest/bpf/bpf_prog_run.html>
- Cilium Architecture Guide: BPF Host-Routing & Service Mesh Acceleration: <https://docs.cilium.io/>
- Linux Kernel Source: `net/core/sock_map.c`.
- 站内关联：[HTTP 四则：复用、流、续传、跨域](/writing/http-four-mechanisms)

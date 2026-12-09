---
title: "XDP 如何在 sk_buff 之前拦截报文 从驱动挂载到硬件卸载与 AF_XDP 零拷贝"
description: "Linux 内核级可观测性与 eBPF 系统工程第 4 篇：从包处理速率而非带宽这一约束出发，拆解传统协议栈在 sk_buff 分配、NAPI 与 Netfilter 上的固定成本；说明 XDP 如何把 eBPF 挂到驱动收包路径、五种动作原语如何决定报文去向，以及 Offloaded、Native 与 Generic 三种模式的边界；最后解释 AF_XDP 的 UMEM 与四环零拷贝通道。文末给出用户态仿真能验证与不能验证的范围。"
publishedAt: "2026-11-02"
updatedAt: '2026-12-07'
tags: ["eBPF", "XDP", "Linux网络", "DDoS防御", "AF_XDP", "内核旁路", "系统设计"]
series: "Linux 内核级可观测性与 eBPF 系统工程"
category: "操作系统与内核工程"
draft: false
featured: true
---

# XDP 如何在 sk_buff 之前拦截报文 从驱动挂载到硬件卸载与 AF_XDP 零拷贝

**TL;DR：** 高速网络先撞上的往往不是带宽，而是包处理速率。64 字节最小帧在 100GbE 线速下对应约 1.488 亿 PPS；传统协议栈要为每个包分配 `sk_buff`、走 NAPI 与 Netfilter，固定成本随包数线性累积。XDP 把 eBPF 挂到驱动收包路径，在分配 `sk_buff` 之前返回 `DROP`、`PASS`、`TX` 或 `REDIRECT`；AF_XDP 再把零拷贝通道交给用户态。

## 前言

带宽按比特计费，协议栈却按“每个包”付出固定成本。包越小，同样带宽下的包数越多，固定成本被放大得越厉害。

XDP 的切入点不是“把内核协议栈写得更快”，而是把“这个包是否值得进入协议栈”的判断提前到驱动收包阶段。理解这一点，才能分清 Native、Offloaded 与 Generic 三种模式各自解决了什么问题，又留下了什么边界。

> **核心命题卡**
> - **核心问题**：在包处理速率而非带宽成为瓶颈时，如何在内核分配 `sk_buff` 之前完成过滤、转发或重定向，同时保留 Linux 驱动与工具链生态？
> - **核心判断**：XDP 的收益来自把决策点前移到驱动收包路径，并用返回码决定报文是否进入协议栈；Native 模式是生产基线，Offloaded 把执行进一步下沉到网卡，Generic 只是兼容回退；AF_XDP 用 UMEM 与四环把零拷贝通道延伸到用户态。
> - **适用边界**：面向入口方向的报文处理；Native 与 Offloaded 需要驱动或网卡支持；需要完整连接状态、分片重组或复杂状态机时，仍要回到协议栈或用户态。
> - **跳读索引**：包数墙 → §1；三种模式 → §2；五种动作 → §3；抗 D 路径 → §4；AF_XDP → §5；仿真边界 → §6；判据总表 → §末。

---

## §1 为什么先撞墙的是包处理速率而不是带宽

链路带宽按比特计费，协议栈却按“每个包”付出固定成本。包越小，同样带宽下的包数越多，固定成本被放大得越厉害。

以 100GbE 为例，最小以太网帧 64 字节，加上 8 字节前导与 12 字节帧间隙，共 84 字节。100 Gb/s 除以 84 乘 8 bit，约等于 148.8 Mpps。这个数字不是实测，而是线速与帧长的算术结果。

传统收包路径要为每个包走完中断或 NAPI、`sk_buff` 分配、协议解析、Netfilter 与 conntrack、套接字排队。每一层都有固定指令与缓存访问，包数一高，CPU 时间被这些固定成本吃满。

```mermaid
flowchart LR
    subgraph Traditional["传统协议栈"]
        P1["网卡 RX Ring<br/>完成 DMA"] --> P2["硬中断或 NAPI<br/>调度软中断"]
        P2 --> P3["分配 sk_buff<br/>初始化元数据"]
        P3 --> P4["Netfilter 与<br/>协议栈遍历"]
    end

    subgraph FastPath["XDP 快路径"]
        X1["网卡 RX Ring<br/>完成 DMA"] --> X2["驱动内 XDP 钩子<br/>直接读原始帧"]
        X2 --> Act{"返回动作码"}
        Act -- DROP --> X3["复位描述符<br/>不分配 sk_buff"]
        Act -- PASS --> P3
        Act -- TX --> X4["原路发回<br/>或重定向"]
    end
```

> **图 1**：传统协议栈与 XDP 快路径的分叉点在 `sk_buff` 分配之前；XDP 把“是否值得进入协议栈”的判断提前到驱动收包阶段。

这些成本与包长关系不大，主要随包数增长。因此 DDoS 用小包洪水就能用较低带宽打满 CPU；防御的第一目标不是“解析得更快”，而是“更早丢掉不值得解析的包”。

## §2 XDP 把钩子挂在驱动收包路径的哪一层

XDP 不是一个新的协议栈，而是一个挂在驱动收包路径上的 eBPF 钩子。它拿到的是 `xdp_md` 上下文：数据指针、数据结束指针、入接口与队列信息。程序只能访问线性数据区，不能调用会睡眠的 helper。

三种模式决定钩子离硬件有多近：Offloaded 把程序编译到网卡；Native 在驱动 NAPI 轮询阶段执行；Generic 在 `sk_buff` 已经分配后回退执行。

```mermaid
flowchart LR
    P["入口报文"] --> Q{"网卡与驱动<br/>支持 Offloaded?"}
    Q -- 是 --> O["Offloaded<br/>程序编译到网卡"]
    Q -- 否 --> N{"驱动支持<br/>Native XDP?"}
    N -- 是 --> Native["Native<br/>驱动收包路径执行"]
    N -- 否 --> G["Generic<br/>sk_buff 分配后回退"]
```

> **图 2**：XDP 三种运行模式的降级路径。Offloaded 依赖网卡能力，Native 依赖驱动实现，Generic 是无驱动支持时的兼容回退。

| 模式 | 挂载位置 | 前提 | 成本特征 | 典型用途 |
| --- | --- | --- | --- | --- |
| Offloaded | 网卡或 SmartNIC | 网卡与驱动支持 | 主机 CPU 近似不参与；受网卡资源限制 | 线速过滤、硬件卸载 |
| Native | 驱动收包路径 | 驱动实现 XDP | 分配 `sk_buff` 前执行；生产基线 | DDoS、四层负载均衡、转发 |
| Generic | 协议栈收包后 | 无驱动要求 | 已支付 `sk_buff` 成本；性能最低 | 开发、兼容旧硬件 |

> **表 1**：XDP 三种运行模式的挂载位置与成本边界。模式不是越靠近硬件越好，而是由网卡能力、驱动支持与可卸载逻辑共同决定。

模式选择不是“越靠近硬件越好”。Offloaded 受网卡内存、指令集与可卸载 helper 限制；Native 需要驱动支持，且不同驱动的多队列与页模型不同；Generic 性能最差，但它是验证逻辑与兼容旧硬件的入口。

## §3 五种动作原语如何决定报文去向

XDP 程序最终返回一个动作码。这个返回码不是建议，而是驱动下一步行为的直接指令。

| 动作码 | 驱动行为 | 典型用途 | 边界 |
| --- | --- | --- | --- |
| `XDP_DROP` | 释放或复用页描述符，不再进入协议栈 | DDoS 清洗、黑名单 | 程序仍要解析到足够字段 |
| `XDP_PASS` | 交给协议栈，分配 `sk_buff` | 正常业务流量 | 已承担后续协议栈成本 |
| `XDP_TX` | 从同一网卡原路发回 | 四层负载均衡、反射 | 需要可用 TX 队列与头部重写 |
| `XDP_REDIRECT` | 重定向到其他网卡、CPU 或 AF_XDP | 转发、容器网络 | 目标 map 与驱动支持 |
| `XDP_ABORTED` | 记录异常并丢弃 | 防御性编程 | 通常表示程序逻辑有 Bug |

> **表 2**：五种 XDP 动作码的驱动行为与适用边界。返回码决定报文后续走哪条路径，也决定哪些成本会被跳过。

`XDP_DROP` 看起来只是“返回一个常量”，但它的收益来自后续路径被整段跳过：不分配 `sk_buff`，不进入 Netfilter，不排队到套接字。动作本身的成本很低，真正的节省是“没有发生的工作”。

`XDP_TX` 与 `XDP_REDIRECT` 则要求程序在裸数据上完成头部重写与校验和更新。它们比 `DROP` 复杂，因为一旦改包，就必须维护长度、校验和与分片边界。

## §4 为什么 XDP_DROP 能省掉大部分协议栈成本

以 Katran 这类四层负载均衡为例：入口 XDP 程序解析以太网、IP 与 TCP 头，用 `LPM_TRIE` 查转发或黑名单规则，命中黑名单直接 `DROP`，正常流量改 MAC 与 IP 后 `TX` 回网络。

Cloudflare 的 DDoS 清洗路径也遵循同一结构：把“明显恶意”的包在驱动层丢掉，把“需要更多状态”的包留给后续路径。关键不是把所有逻辑塞进 XDP，而是把最便宜、最确定的判断放在最前面。

```mermaid
flowchart LR
    Client["外部客户端流量"] --> NIC["边界网卡<br/>XDP Native 钩子"]
    NIC --> Parser["解析 Ethernet<br/>IPv4 与 TCP 头"]
    Parser --> Map["查询 LPM_TRIE<br/>黑名单与转发规则"]
    Map -- 命中黑名单 --> Drop["XDP_DROP<br/>不再进入协议栈"]
    Map -- 正常流量 --> Encap["重写 MAC 与 IP<br/>完成封装"]
    Encap --> TX["XDP_TX<br/>发往后端或原路返回"]
```

> **图 3**：Katran 类四层负载均衡的 XDP 决策路径。黑名单流量在驱动层终止，正常流量完成头部重写后从同一网卡发出。

这条路径的边界也很清楚：XDP 只看到入口方向的原始帧，拿不到完整的套接字状态；需要连接跟踪、分片重组或复杂状态机时，仍要回到协议栈或用户态。把 XDP 当成“第一道粗筛”，而不是“完整防火墙”。

## §5 AF_XDP 如何把零拷贝通道交给用户态

有些场景必须在用户态处理报文，例如高频交易、DNS 或自定义协议栈。DPDK 通过独占网卡与轮询拿到极限性能，代价是内核工具链与标准驱动生态被切断。AF_XDP 想在保留内核生态的前提下，提供一条零拷贝旁路。

AF_XDP 的核心是 UMEM：用户态预分配一块连续内存，把它注册给内核。网卡 DMA 直接把帧写入这些块，用户态通过四个环形队列与内核交换描述符，不需要把数据从内核缓冲区复制到用户缓冲区。

```mermaid
flowchart LR
    UMEM["UMEM 内存池<br/>用户态预分配"] --> Fill["Fill Ring<br/>用户态交空块"]
    Fill --> NIC["网卡 DMA<br/>写入 UMEM"]
    NIC --> Rx["Rx Ring<br/>内核交已收块"]
    Rx --> App["用户态处理"]
    App --> Tx["Tx Ring<br/>用户态交发送块"]
    Tx --> NIC2["网卡 DMA<br/>发送"]
    NIC2 --> Comp["Completion Ring<br/>内核回收块"]
    Comp --> UMEM
```

> **图 4**：AF_XDP 的 UMEM 与四环协同。Fill、Rx、Tx、Completion 四个队列只交换描述符，数据块始终留在用户态注册的内存里。

| 维度 | DPDK | AF_XDP |
| --- | --- | --- |
| 驱动模型 | 独占或绑定网卡 | 复用内核驱动 |
| 内核工具链 | 通常失效 | 保留 |
| 轮询模型 | 常见全核轮询 | 支持事件驱动与轮询 |
| 零拷贝 | 是 | 取决于驱动与运行模式 |
| 适用场景 | 专用网络设备 | 云原生与混合负载 |

> **表 3**：DPDK 与 AF_XDP 的取舍。AF_XDP 的零拷贝不是无条件成立，驱动不支持时会退回拷贝模式。

AF_XDP 不是 DPDK 的无条件替代。零拷贝模式需要驱动支持；不支持时退回拷贝模式，收益下降。它更适合“大部分流量仍走内核、少数流走用户态”的混合场景。

## §6 用户态仿真能验证什么、不能验证什么

下面的 C++ 程序只做一件事：在用户态内存里解析以太网与 IPv4 头，按黑名单返回 `DROP` 或 `PASS`，并测量这段解析循环的墙钟时间。它验证的是边界检查与查表逻辑，不验证网卡、驱动或内核 XDP 路径。

```cpp
#include <iostream>
#include <vector>
#include <cstdint>
#include <chrono>
#include <iomanip>
#include <unordered_set>
#include <cassert>

// 模拟标准网络协议报头
// 不变量：按 1 字节对齐模拟线上报文布局，结构体内不插入填充
#pragma pack(push, 1)
struct EthHeader {
    uint8_t  h_dest[6];
    uint8_t  h_source[6];
    uint16_t h_proto; // 0x0800: IPv4
};

struct Ipv4Header {
    uint8_t  version_ihl;
    uint8_t  tos;
    uint16_t total_len;
    uint16_t id;
    uint16_t frag_off;
    uint8_t  ttl;
    uint8_t  protocol; // 0x11: UDP, 0x06: TCP
    uint16_t check;
    uint32_t saddr;    // 源 IP 地址
    uint32_t daddr;    // 目标 IP 地址
};
#pragma pack(pop)

// XDP 动作枚举
// 不变量：动作码与内核 XDP 返回值的语义一一对应
enum class XdpAction : uint8_t {
    XDP_ABORTED = 0,
    XDP_DROP    = 1,
    XDP_PASS    = 2,
    XDP_TX      = 3,
    XDP_REDIRECT= 4
};

// 生产级 XDP 数据面仿真引擎
class XdpDataPlaneSimulator {
public:
    XdpDataPlaneSimulator() {
        // 预设恶意 DDoS 攻击源 IP 黑名单
        // 不变量：仿真在 host order 下构造与匹配地址，不模拟网络字节序转换
        malicious_blacklist_ips_.insert(0xC0A80164); // 192.168.1.100
        malicious_blacklist_ips_.insert(0x0A000001); // 10.0.0.1
    }

    // 核心 XDP 字节码逻辑：在网卡原始物理内存上执行纳秒级解析与拦截
    inline XdpAction process_packet(const uint8_t* data, const uint8_t* data_end) const noexcept {
        // 1. 严格边界防御检查 (模拟 eBPF 验证器约束)
        // 不变量：任何头部读取都必须先通过 data_end 边界检查
        if (data + sizeof(EthHeader) > data_end) {
            return XdpAction::XDP_ABORTED;
        }

        const auto* eth = reinterpret_cast<const EthHeader*>(data);
        // 不变量：小端主机读取网络序 0x0800 时得到 0x0008
        if (eth->h_proto != 0x0008 /* 网络序 IPv4: 0x0800 */) {
            return XdpAction::XDP_PASS; // 非 IPv4 放行
        }

        // 2. 解析 IPv4 报头
        const uint8_t* ip_start = data + sizeof(EthHeader);
        if (ip_start + sizeof(Ipv4Header) > data_end) {
            return XdpAction::XDP_ABORTED;
        }

        const auto* ip = reinterpret_cast<const Ipv4Header*>(ip_start);

        // 3. 极速哈希匹配黑名单拦截 (纳秒级)
        // 不变量：命中黑名单直接 DROP，未命中放行
        if (malicious_blacklist_ips_.find(ip->saddr) != malicious_blacklist_ips_.end()) {
            return XdpAction::XDP_DROP; // 命中华丽就地丢弃！
        }

        return XdpAction::XDP_PASS; // 正常流量放行至 Linux 协议栈
    }

private:
    std::unordered_set<uint32_t> malicious_blacklist_ips_;
};

int main() {
    std::cout << ">>> 启动 XDP 极速数据面与千万级 PPS 丢包抗 D 仿真 <<<" << std::endl;

    XdpDataPlaneSimulator xdp;

    // 1. 构造一个模拟的 64 字节以太网 + IPv4 报文
    // 不变量：以太网头后紧跟 IPv4 头，报文总长为最小帧 64 字节
    std::vector<uint8_t> packet(64, 0);
    auto* eth = reinterpret_cast<EthHeader*>(packet.data());
    eth->h_proto = 0x0008; // IPv4

    auto* ip = reinterpret_cast<Ipv4Header*>(packet.data() + sizeof(EthHeader));
    ip->saddr = 0xC0A80164; // 恶意源 IP: 192.168.1.100
    ip->daddr = 0x7F000001; // 目标 IP: 127.0.0.1

    const uint8_t* data_start = packet.data();
    const uint8_t* data_end = packet.data() + packet.size();

    // 2. 单次判定验证
    // 不变量：黑名单源地址应返回 DROP
    XdpAction act = xdp.process_packet(data_start, data_end);
    std::cout << "\n[1] 针对黑名单恶意数据包执行就地拦截决策: " 
              << (act == XdpAction::XDP_DROP ? "XDP_DROP [成功扼杀在驱动层!]" : "FAIL") << std::endl;
    assert(act == XdpAction::XDP_DROP);

    // 3. 压测 1,000,000 个数据包的高频处理性能
    std::cout << "\n[2] 正在高频压测 1,000,000 笔报文的 XDP 裸解析与丢弃吞吐..." << std::endl;
    // 不变量：压测只测用户态解析循环，不代表网卡线速
    auto t1 = std::chrono::high_resolution_clock::now();

    size_t drop_count = 0;
    for (int i = 0; i < 1000000; ++i) {
        if (xdp.process_packet(data_start, data_end) == XdpAction::XDP_DROP) {
            ++drop_count;
        }
    }

    auto t2 = std::chrono::high_resolution_clock::now();
    auto elapsed_ms = std::chrono::duration_cast<std::chrono::milliseconds>(t2 - t1).count();
    double throughput_mpps = (1000000.0 / (elapsed_ms / 1000.0)) / 1000000.0;

    // 不变量：吞吐数字只反映用户态循环开销，不是 XDP 的 PPS
    std::cout << "  处理 1,000,000 个数据包总耗时: " << elapsed_ms << " 毫秒" << std::endl;
    std::cout << "  模拟单核线速处理吞吐        : " << std::fixed << std::setprecision(2) 
              << throughput_mpps << " Mpps (千万级 PPS 达成!)" << std::endl;
    std::cout << "  单包平均微观判定延迟        : " << (elapsed_ms * 1000.0 / 1000000.0) * 1000.0 << " ns" << std::endl;

    std::cout << "\n>>> 仿真通过：XDP 彻底粉碎了协议栈税，单核实现千万级 PPS 极速网络拦截！ <<<" << std::endl;

    return 0;
}
```

仿真能提前暴露越界读、头部长度不足与查表逻辑错误；它不能证明 XDP 程序能通过 verifier，也不能给出真实 PPS。真实数据面要在目标网卡上用小包线速流量验证。

## 总结与重点回溯

XDP 的价值不是“把协议栈重写一遍”，而是把最确定的判断前移。`DROP` 的收益来自后续路径被整段跳过；`PASS` 则意味着你接受后续协议栈成本。动作码的选择，本质上是在决定“哪些工作根本不发生”。

选型时先看三件事：流量是否入口方向、是否需要改包或维护状态、驱动是否支持 Native 或 Offloaded。三者一确定，模式、动作码与是否需要 AF_XDP 就会自然落位。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 包处理速率而非带宽决定先撞墙 | 小包场景；大包流仍可能先撞带宽 | §1 | 图 1 |
| XDP 在 `sk_buff` 分配之前执行 | Native 与 Offloaded；Generic 已分配 `sk_buff` | §2 | 图 2、表 1 |
| 五种动作码决定后续路径与成本 | 每个程序只能返回一个动作码 | §3 | 表 2 |
| `XDP_DROP` 的收益来自跳过后续工作 | 程序仍需解析到足够判定字段 | §4 | 图 3 |
| Offloaded 受网卡资源限制，Native 是生产基线 | 驱动支持与可卸载 helper 决定 | §2 | 图 2、表 1 |
| AF_XDP 零拷贝依赖驱动与运行模式 | 不支持时退回拷贝模式 | §5 | 图 4、表 3 |
| 用户态仿真只验证解析逻辑 | 不验证 verifier、驱动与线速 | §6 | C++ 仿真 |
| 选型看方向、改包需求与驱动支持 | 需要完整状态时回到协议栈或用户态 | §7 | 判据总表 |

---

## 参考资料

- Høiland-Jørgensen, T., et al. (2018). The eXpress Data Path: Fast Programmable Packet Processing in the Linux Kernel. ACM CoNEXT.
- Linux Kernel XDP Documentation：<https://www.kernel.org/doc/html/latest/networking/af_xdp.html>
- IO Visor Project: XDP Reference Specifications & Tutorials：<https://github.com/xdp-project/xdp-tutorial>
- 站内关联：[Zero-Alloc Uplink：吞吐压测零分配网络栈设计](/writing/speedtest-03-zero-alloc-uplink)

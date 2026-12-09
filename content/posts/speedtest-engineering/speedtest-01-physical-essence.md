---
title: "网络测速的物理本质与带宽计量模型"
description: "从传输层第一性原理拆解网络测速：带宽时延积（BDP）物理瓶颈、香农信息熵与硬件透明压缩阻断、TCP Cubic vs BBR 升窗特性对比、以及 100ms 离散时间片 P90 截尾滤波数学模型。"
publishedAt: "2026-08-27"
updatedAt: "2026-12-08"
tags: ["网络协议", "测速", "性能优化", "TCP", "开源教程"]
draft: false
featured: true
series: "网络测速与极限吞吐工程"
---

**TL;DR：** 很多人以为网络测速就是“发起一个 HTTP 请求下载大文件并除以耗时”，这在千兆宽带和 5G 时代会导致严重失真的测量结果。

**网络测速的物理本质是在受控时间内激发物理链路的瓶颈容量，并由接收端提取出平稳工作状态下的有效吞吐率（Goodput）。**

本文作为《网络测速与极限吞吐工程》系列第一篇，从物理层与传输层第一性原理出发，剖析带宽时延积（BDP）对飞行数据（In-flight Data）的硬性约束；推导香农信息熵（Shannon Entropy $\ge 7.999$）如何阻断电信运营商的硬件透明压缩加速；对比 TCP Cubic 与 BBR 拥塞控制算法在无线偶发丢包下的表现差异；并给出基于 100ms 离散切片的 P90 截尾加权滤波数学模型。

## 前言

测速结果失真的根源，通常不在测速脚本的统计代码，而在测量路径本身没有进入稳态：窗口不够大、载荷可被压缩、拥塞控制被误码打断，任何一个前提缺失，测到的都只是链路的一个瞬时切片。

下面按“物理约束 → 防伪 → 升窗 → 稳态提取”的顺序，把四个前提拆成可验证的机制；每个结论都标明成立边界，不把单连接测量结果直接外推为运营商或数据中心的容量结论。

> **核心命题卡**
> - **核心问题**：网络测速到底在测文件下载耗时，还是在受控时间内激发并提取物理链路的稳态有效吞吐？
> - **核心判断**：测速必须同时满足三个物理前提——维持 BDP 大小的飞行数据、发送高熵不可压缩载荷、用抗丢包拥塞控制快速升窗，再用截尾滤波提取稳态 Goodput；缺一项就会系统性失真。
> - **适用边界**：结论针对单连接、有线或无线接入链路的稳态吞吐测量；不覆盖多流聚合、应用层协议开销、跨地域 CDN 调度或运营商策略限速的完整归因。
> - **跳读索引**：BDP 与飞行数据 → §1；高熵防压缩 → §2；Cubic/BBR 升窗 → §3；P90 稳态滤波 → §4；判据总表 → 总结。

---

![测速的物理本质：为什么测速不是测文件下载？BDP 带宽时延积、TCP 拥塞控制与满载管道](../../../public/images/speedtest-physical-essence-bandwidth-delay-product.svg)

> **图 1**：测速的四个物理前提——BDP 维持飞行数据、高熵载荷阻断压缩、抗丢包拥塞控制快速升窗、截尾滤波提取稳态吞吐。

## §1 传输瓶颈由带宽时延积与飞行数据共同决定

在物理网络中，单条连接的极限吞吐并不直接等于网卡的标称物理速率，而是受限于**带宽时延积（Bandwidth-Delay Product, BDP）**：

$$\text{BDP} = \text{物理瓶颈带宽 (Bottleneck Bandwidth)} \times \text{往返时延 (RTT)}$$

```text
// 不变量：BDP 由瓶颈带宽与 RTT 共同决定，缓冲区小于 BDP 时窗口而非光纤成为上限
【千兆光纤链路 BDP 实例】
带宽 = 1000 Mbps, 往返时延 RTT = 30 ms (0.03 s)
BDP = (1000 * 10^6 * 0.03) / 8 = 3,750,000 字节 ≈ 3.57 MB
```

这意味着：在任意时刻，从服务端网卡经由光纤传输、直到客户端网卡接收的整条物理管道中，**必须始终保持有 3.57MB 的飞行数据（In-flight Data / Unacknowledged Data）处于传输状态，物理链路才能被 100% 打满**。

```mermaid
flowchart LR
    %% 不变量：任一时刻管道内常驻的飞行数据必须达到 BDP，发送与接收缓冲区都不能小于它
    subgraph Pipe["物理传输管道 (BDP = 3.57MB)"]
        Sender["服务端发送队列<br/>(SO_SNDBUF >= 3.57MB)"] -->|"以 Pacing Rate 倾泻数据"| InFlight["光纤中飞行的数据包<br/>(In-flight Data)"]
        InFlight --> Receiver["客户端接收队列<br/>(SO_RCVBUF >= 3.57MB)"]
    end

    Receiver -.->|"ACK 确认报文"| Sender
```

> **图 2**：BDP 把“带宽”翻译成管道内必须常驻的飞行数据量；缓冲区小于 BDP 时，窗口而非光纤决定吞吐。

如果操作系统内核套接字缓冲区（`SO_SNDBUF` / `SO_RCVBUF`）配置过小（例如传统的 64KB 默认值），或者 TCP 滑动窗口被拥塞控制算法限制，即使物理光纤支持万兆，单连接实测带宽也只能达到：

$$\text{Throughput}_{\max} = \frac{\text{Window Size}}{\text{RTT}} = \frac{64 \times 1024 \times 8}{0.03} \approx 17.47 \text{ Mbps}$$

这就是为什么在千兆网络下，未经调优的单一 HTTP GET 请求无法测出真实带宽。

## §2 香农信息熵阻断硬件透明压缩

### 硬件压缩会把重复字节压成线速假象

现代电信骨干网路由器、移动 4G/5G 基站核心网网关（PGW / UPF）以及企业级深层包检测（DPI）防火墙，广泛集成了基于硬件（ASIC / FPGA）的透明数据流压缩模块（常见算法为 LZ4、Snappy、Deflate）：

- **欺骗现象**：若测速服务发送由单一字符填充的静态数据（如全 `0x00` 或重复字符串 `0x5A`），中间硬件设备会在几个微秒内识别出重复模式，将其无损压缩为原大小的 **0.1% ~ 1%** 进行物理传输；
- **测量失真**：客户端在收到报文并解压后，还原出 100MB 有效载荷，但线路上实际仅流经了 1MB 物理数据。客户端如果按接收载荷除以耗时，会在百兆宽带上测出 **5000Mbps 甚至上万兆** 的失真速率。

### 均匀字节分布的香农熵构成压缩防线

为了彻底阻断任何无损压缩算法，发送端的数据必须具备最高的信息不确定性。对于离散随机变量 $X$（每个字节 $x_i \in [0, 255]$），其香农信息熵公式为：

$$H(X) = -\sum_{i=0}^{255} P(x_i) \log_2 P(x_i)$$

当 256 种字节出现的概率完全均匀相等，即 $P(x_i) = \frac{1}{256}$ 时，信息熵达到理论最大值：

$$H_{\max} = -\sum_{i=0}^{255} \frac{1}{256} \log_2 \left(\frac{1}{256}\right) = 8.0 \quad (\text{bits/byte})$$

```ts
// entropy.ts
export function calculateShannonEntropy(buffer: Uint8Array): number {
  // 不变量：熵只由字节频率分布决定，均匀分布时趋近 8 bits/byte
  // 统计 256 种字节值各自出现的次数
  const freqs = new Uint32Array(256);
  for (let i = 0; i < buffer.length; i++) {
    freqs[buffer[i]]++;
  }

  let entropy = 0.0;
  const total = buffer.length;
  for (let i = 0; i < 256; i++) {
    if (freqs[i] > 0) {
      const p = freqs[i] / total;
      // 按香农公式累加 -p * log2(p)
      entropy -= p * Math.log2(p);
    }
  }
  // 均匀随机数据应接近 8.0 bits/byte
  return entropy;
}
```

**工程落地法则**：服务端在初始化阶段利用 CSPRNG（加密级安全伪随机数生成器）在内存中预先生成一块 **64MB 的静态高熵内存池**（实测 $H \ge 7.9999$）。测速推流时，仅通过环形切片（Ring Buffer Slice）直接读取，**实现 0% 运行时 CPU 随机数计算开销，同时彻底破坏中间硬件压缩**。

## §3 TCP Cubic 与 BBR 在无线偶发丢包下的升窗差异

```mermaid
graph LR
    %% 不变量：Cubic 以丢包作为拥塞信号，BBR 以 BtlBw 与 RTprop 作为控制输入
    subgraph Cubic["传统 TCP Cubic 拥塞控制"]
        C1["把丢包视为拥塞"] --> C2["一旦遇到 1% 偶发误码丢包"]
        C2 --> C3["拥塞窗口乘性缩减 (cwnd = cwnd * 0.7)"]
        C3 --> C4["吞吐骤降，无法激发千兆线速"]
    end

    subgraph BBR["现代 TCP BBR 拥塞控制"]
        B1["基于物理模型测量 BtlBw 与 RTprop"] --> B2["以 Pacing Rate 恒定速率注满管道"]
        B2 --> B3["容忍 2% 无线偶发丢包"]
        B3 --> B4["1~2 个 RTT 瞬间爬满千兆稳态"]
    end
```

> **图 3**：同一偶发丢包事件下，Cubic 把误码当拥塞而缩减窗口，BBR 用 BtlBw 与 RTprop 维持注水速率。

### Cubic 把无线误码误判为拥塞

Cubic 基于丢包驱动（Loss-based）。在移动 Wi-Fi 6 或 5G 环境中，无线空口存在物理反射与衰减，常存在 **0.5% ~ 1% 的非拥塞性偶发误码丢包**。Cubic 无法区分“误码丢包”与“网络拥塞”，一旦丢包就将拥塞窗口乘性缩减并退回慢启动，导致 10 秒测试期内吞吐曲线剧烈锯齿波动，无法激发物理信道极限。

### BBR 用 BtlBw 与 RTprop 绕开丢包信号

BBR（Bottleneck Bandwidth and RTT）由 Google 提出，它不以丢包作为拥塞信号，而是交替测量：

- 链路的最大交付速率：$BtlBw$（Bottleneck Bandwidth）；
- 链路的最小固有传播时延：$RTprop$（Round-Trip Propagation Time）。

BBR 在连接建立后以恒定起跑速率（Pacing Rate）在 1~2 个 RTT 内注满管道，对 2% 以内的无线随机丢包不触发窗口缩减，能够稳定输出千兆物理线速。

## §4 稳态提取依赖 100ms 离散采样与 P90 截尾滤波

测速的目标是度量物理链路在**稳定承载状态下的有效吞吐（Goodput）**，必须剔除启动阶段与拆除阶段的非稳态噪声。

![测速工程稳态采样窗口与 10% 截尾平均数 (Trimmed Mean) 消除波动模型](../../../public/images/speedtest-trimmed-mean-sampling-window.svg)

> **图 4**：稳态窗口剔除前 1.5s 爬坡与后 0.5s 拆除段，P90 截尾抵御瞬时抖动。

### 瞬时速率由相邻字节差与采样间隔决定

设测试总时长 $T = 10\text{s}$，采样间隔 $\Delta t = 100\text{ms}$，共采集 $N = 100$ 个时间切片。第 $k$ 个切片的瞬时速率为：

$$R_k = \frac{(B_k - B_{k-1}) \times 8}{\Delta t} = \frac{\Delta B_k \times 8}{0.1} \quad (\text{bps})$$

### 截尾窗口剔除爬坡与拆除阶段

```ts
// filter.ts
export class SpeedSampleFilter {
  /**
   * 计算稳态有效速率（P90 截尾滤波）
   */
  public static calculateSteadyGoodput(samples: number[]): {
    goodputMbps: number;
    p90Mbps: number;
    p50Mbps: number;
    rawCount: number;
    validCount: number;
  } {
    // 不变量：稳态窗口只保留 [15, N-5) 区间，P90 索引被钳在 [0, M-1]
    // 1. 剔除前 1.5s (前 15 个点) 慢启动爬坡，剔除后 0.5s (后 5 个点) 拆除阶段
    const warmUpCutoff = 15;
    const tearDownCutoff = samples.length - 5;

    if (samples.length <= warmUpCutoff + 5) {
      throw new Error("Insufficient sample points for steady-state calculation.");
    }

    const steadySamples = samples.slice(warmUpCutoff, tearDownCutoff);

    // 2. 升序排序
    steadySamples.sort((a, b) => a - b);
    const M = steadySamples.length;

    // 3. 计算 P90 与 P50 次序统计量
    const p90Index = Math.min(M - 1, Math.floor(M * 0.9));
    const p50Index = Math.min(M - 1, Math.floor(M * 0.5));

    const p90RateBps = steadySamples[p90Index];
    const p50RateBps = steadySamples[p50Index];

    return {
      goodputMbps: +(p90RateBps / 1_000_000).toFixed(2),
      p90Mbps: +(p90RateBps / 1_000_000).toFixed(2),
      p50Mbps: +(p50RateBps / 1_000_000).toFixed(2),
      rawCount: samples.length,
      validCount: M,
    };
  }
}
```

## 总结与重点回溯

回到前言的核心矛盾：测速不是“下载一个文件再除以时间”，而是在受控窗口内同时满足四个物理前提。BDP 决定管道里必须常驻多少飞行数据，高熵载荷决定线上真实流经多少字节，拥塞控制决定窗口能否在测量窗口内爬到瓶颈，截尾滤波决定最终数字是否代表稳态。任一前提缺失，测到的都不是链路容量。

把这四步串起来，就能解释同一根千兆宽带在不同测速工具上为何会给出不同结果；也能反过来指导排查——先确认窗口是否达到 BDP，再确认载荷是否可压缩，最后才怀疑算法和滤波。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 单连接吞吐受 BDP 约束 | 缓冲区与拥塞窗口足够大；否则窗口而非光纤决定上限 | §1 | 图 2、3.57MB 计算 |
| 高熵载荷阻断透明压缩 | 载荷接近均匀分布；低熵数据会被中间设备压缩 | §2 | 图 1、香农熵公式 |
| BBR 比 Cubic 更适合偶发丢包链路 | 丢包主要来自无线误码而非真实拥塞；仍受 BDP 与缓冲区约束 | §3 | 图 3 |
| P90 截尾滤波提取稳态 Goodput | 测量窗口足够长，且已剔除爬坡与拆除段 | §4 | 图 4、采样公式 |

## 参考资料

- RFC 6349: *Framework for TCP Throughput Testing*
- BBR: Congestion-Based Congestion Control (ACM Queue 2016)
- Shannon, C. E. (1948). *A Mathematical Theory of Communication*. Bell System Technical Journal.
- Linux Kernel TCP Buffer Sizing & `tcp_bbr` Source Code
- 系列后续：[万兆下行测速的零拷贝与高熵数据灌水](/writing/speedtest-02-zero-copy-downlink)

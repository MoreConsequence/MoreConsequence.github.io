---
title: "上行测速的零堆分配客户端与极速 Sink 服务端"
description: "上行测速全链路工程深度拆解：移动端内存陷阱（Android ART GC 掉帧与 iOS RunLoop autoreleasepool OOM 崩溃）、客户端零堆分配（Zero Heap Allocation）只读切片推流、服务端 TCP Zero-Window（零窗口）反压本质与极速黑洞（Sink Buffer）无锁实现。"
publishedAt: "2026-08-27"
updatedAt: "2026-12-08"
tags: ["移动端开发", "性能优化", "高并发", "Linux内核", "开源教程"]
draft: false
featured: false
series: "网络测速与极限吞吐工程"
---

**TL;DR：** 下行测速考验的是服务端的推流性能，上行测速则是对两端的同时压榨：一端是移动端的内存稳定性，另一端是服务端的消费吞吐极限。

在千兆上行测试中，移动端 App 每秒要向外推送上百兆字节，极易触发 Android ART 的 Stop-the-World GC 掉帧，或 iOS Autoreleasepool 的 OOM 崩溃。

而在服务端，只要应用层读取迟缓哪怕几个毫秒，Linux 内核套接字接收队列（`Recv-Q`）就会溢出并向客户端通告 `TCP ZeroWindow`（零窗口），测速曲线随即断崖暴跌归零。

本文作为《网络测速与极限吞吐工程》系列第三篇，拆解移动端**零堆分配（Zero Heap Allocation）只读切片架构**，并实现单核吞吐超 40Gbps 的**服务端无锁数据黑洞（Sink Buffer）**。

## 前言

上行测速是下行测速的对称面：数据从移动端流向测量节点，两端都要在千兆速率下连续工作十秒以上，任何一端掉队，测出的都不是链路能力。

移动端的问题是内存分配器，服务端的问题是应用层读取慢于内核到达。下文按“分配发生在哪里 → 分配如何拖垮 GC 与 Autoreleasepool → 零堆分配推流 → 读取迟缓如何触发零窗口 → 栈上读取加原子计数的实现 → 计量为何只能取服务端读数”的顺序展开。

> **核心命题卡**
> - **核心问题**：上行测速中，移动端如何在不产生堆分配的前提下持续推流，服务端又如何消费得比网络到达更快，从而不让本地内存成为吞吐上限？
> - **核心判断**：上行吞吐的上限不在客户端的发送队列，而在“移动端每字节的分配次数”与“服务端每次 `read` 的代价”。推流侧把缓冲固定为常驻只读切片，消费侧把缓冲放在栈上并用原子指令计量，两端才不会互相拖累。
> - **适用边界**：面向单机测速节点与移动端直连场景；不覆盖多机聚合、应用层加密与协议封装开销、运营商侧限速，也不适用于需要落盘留存的流量。
> - **跳读索引**：内存陷阱 → §1；零窗口反压 → §2；黑洞实现 → §3；权威计量 → §4；判据总表 → 总结。

---

![上行吞吐的内存黑洞：移动端零堆分配推流与服务端极速 Sink 架构](../../../public/images/speedtest-zero-alloc-uplink-blackhole-sink.svg)

> **图 1**：上行测速的两段数据面——移动端的常驻只读切片与服务端的栈上读取黑洞，任何一段引入分配或阻塞都会把吞吐拉回内存子系统。

## §1 移动端的致命陷阱是把分配写进推流循环

在 1000Mbps 上行测速中，客户端每秒需产生约 125MB 二进制数据并推入套接字。持续 10 秒的测试期间累计处理超过 1.25GB，任何一次落在循环内的堆分配都会被放大成数万个短期对象。

```mermaid
flowchart LR
    %% 不变量：推流循环内不得产生任何堆对象，缓冲区在进程生命周期内只分配一次
    subgraph Bad["反模式：循环内动态分配 byte[]"]
        B1["推流循环 new byte[64KB]"] --> B2["每秒产生数万短期堆对象"]
        B2 --> B3["Android ART 频繁 GC<br/>CPU 被抢占，UI 卡死掉帧"]
        B2 --> B4["iOS Autoreleasepool 延迟释放<br/>内存飙至 600MB+ 触发 Jetsam 强杀"]
    end

    subgraph Good["工业级标准：全生命周期零堆分配"]
        G1["预分配 2MB 静态常驻 Buffer<br/>(Native 内存驻留，填充高熵数据)"] --> G2["多线程只读共享切片<br/>(Slice Pointer 指针视图)"]
        G2 --> G3["循环推入系统套接字<br/>全链路 0 次 GC / 0 次堆分配"]
    end

    Bad ~~~ Good
```

> **图 2**：两种推流循环的差异只在分配位置——把 `new` 留在循环内，内存压力就由垃圾回收器承担；把它移到启动阶段，循环只剩指针与长度。

### Android 的年轻代会被短期字节数组塞满

在推流循环中频繁创建临时数组（`byte[] chunk = new byte[64 * 1024];`），每秒会产生 2,000 个 64KB 对象，瞬间将年轻代（Young Gen Eden Space）塞满，迫使 ART 频繁触发 **Concurrent Copying GC**。

后果不是单次停顿，而是持续占用：CPU 周期被垃圾回收线程抢占，主线程 UI 渲染掉帧卡死，最终触发系统的 **Low Memory Killer (LMK)** 将 App 强制杀死。

### iOS 的 autorelease 对象会堆积到 Jetsam 阈值

在 Swift / Objective-C 循环中使用 `Data(bytes: ...)` 时，会被包装成 autorelease 对象。GCD 子线程或繁忙的主 RunLoop 不会及时排空自动释放池，对象便在其中持续累积。

App 物理内存曲线会在 3 秒内从 40MB 飙升至 600MB+，直接触发 iOS 系统的 **Jetsam 机制**并抛出 OOM 崩溃。

### 预分配一块常驻切片就能把分配移出循环

```ts
// mobile-zero-alloc-sender.ts
export class MobileSpeedtestUploader {
  private static readonly BUFFER_SIZE = 2 * 1024 * 1024; // 2MB 静态常驻只读切片
  private static readonly CHUNK_SIZE = 64 * 1024;        // 64KB 单次发送块
  private static staticBuffer: Uint8Array | null = null;

  /**
   * App 启动时全局只分配一次，全生命周期复用
   */
  public static initStaticBuffer(): void {
    if (!this.staticBuffer) {
      this.staticBuffer = new Uint8Array(this.BUFFER_SIZE);
      // 填充高熵伪随机数
      crypto.getRandomValues(this.staticBuffer);
    }
  }

  /**
   * 零堆分配循环推流
   */
  public static async runUploadLoop(
    socketWriteFn: (chunk: Uint8Array) => Promise<number>,
    isRunning: () => boolean
  ): Promise<void> {
    this.initStaticBuffer();
    const buffer = this.staticBuffer!;
    let offset = 0;

    while (isRunning()) {
      // 不变量：subarray 只创建指向同一 ArrayBuffer 的视图，循环内不新增堆对象
      // 通过 TypedArray.subarray 零拷贝获取只读切片视图（不产生任何堆内存分配）
      const chunkView = buffer.subarray(offset, offset + this.CHUNK_SIZE);

      await socketWriteFn(chunkView);

      // 不变量：offset 始终满足 offset + CHUNK_SIZE <= BUFFER_SIZE，越界即回绕
      offset += this.CHUNK_SIZE;
      if (offset + this.CHUNK_SIZE > this.BUFFER_SIZE) {
        offset = 0; // 环形复用
      }
    }
  }
}
```

这段代码的关键不在 `subarray` 写法本身，而在它把分配点从高频循环收敛到启动时的一次性初始化：GC 的输入从每秒数万对象变成零。

## §2 应用层读取迟缓会把自己的内核队列推入零窗口

这是上行测速服务端最隐蔽、最严重的系统级故障。

![TCP Zero-Window 零窗口反压导致网卡上行队列拥塞与内核锁死机理](../../../public/images/speedtest-tcp-zero-window-backpressure-flow.svg)

> **图 3**：应用层读取慢于内核到达时，接收队列被填满，内核以零窗口通告把压力反向施加给发送端。

### 反压由队列填充速度差触发

TCP 是基于接收端滑动窗口的端到端流控协议。若服务端应用层在 `read()` 循环中做了任何耗时操作，消费速度就会塌陷：

- 打印了格式化日志（`log.Printf`）；
- 尝试解析请求体 JSON；
- 进行了内存二次拷贝或向 Channel / 队列中投递；
- 发生了互斥锁竞争（Mutex Contention）。

服务端的单核消费速度可能从 40Gbps 骤降到几百兆。客户端仍以千兆速率推流时，内核套接字接收队列（`Recv-Q`）会在数毫秒内被填满，Linux 协议栈随即发出 **`TCP ZeroWindow`** 报文。

客户端操作系统的 TCP 发送引擎被强制刹车挂起，测速图表上的上行速率瞬间归零，呈现灾难性的断崖锯齿。窗口重新张开后流量又骤增，于是曲线表现为持续的锯齿震荡而非平滑下降。

## §3 极速黑洞用栈读取加速原子计数逼近网络到达速度

服务端处理上行测速的唯一职责是：以超越网络到达速度的吞吐率，把数据从内核态读出并瞬间丢弃，同时以原子指令完成权威计量。

```mermaid
flowchart LR
    %% 不变量：读取路径不得出现锁、二次拷贝或通道投递，heap 分配次数恒为 0
    Socket["套接字接收队列 (SO_RCVBUF=32MB)"] -->|"conn.Read(stackBuf)"| Stack["栈上 64KB 临时缓冲区 (CPU L1/L2 Cache 驻留)"]
    Stack -->|"丢弃数据内容 (零I/O, 零落地)"| Blackhole["/dev/null 数据黑洞"]
    Stack -->|"atomic.AddUint64(&totalBytes, n)"| Atomic["无锁原子计数器 (权威实收计量)"]
```

> **图 4**：同一份读到的字节兵分两路——内容被丢弃，长度进入原子计数器；两条路径都不接触堆、锁或磁盘。

### 栈上缓冲区与原子累加构成本地无锁数据面

```go
// sink_server.go
package main

import (
	"io"
	"net"
	"sync/atomic"
	"time"
)

type SpeedtestSinkServer struct {
	TotalReceivedBytes uint64
}

func (s *SpeedtestSinkServer) HandleUplinkConnection(conn net.Conn) {
	defer conn.Close()

	// 1. 设置套接字参数：扩大接收缓冲区并禁用延迟 ACK
	if tcpConn, ok := conn.(*net.TCPConn); ok {
		tcpConn.SetReadBuffer(32 * 1024 * 1024) // 32MB Recv-Q
		tcpConn.SetNoDelay(true)
	}

	// 2. 关键：仅在当前 Goroutine 调用栈上分配 64KB 临时缓冲
	// 不变量：stackBuf 由逃逸分析判定驻留栈空间，循环内不发生堆分配
	var stackBuf [64 * 1024]byte

	for {
		// 设置单次读取超时保护，防止恶意挂起
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))

		n, err := conn.Read(stackBuf[:])
		if n > 0 {
			// 3. 极速黑洞处理：使用 CPU 原生原子指令更新全局计数器
			// 不变量：计数器只由原子操作推进，其值恒等于所有连接读到的字节总和
			// 全程无锁、无二次内存拷贝、无通道投递
			atomic.AddUint64(&s.TotalReceivedBytes, uint64(n))
		}

		if err != nil {
			if err != io.EOF {
				// 处理连接异常中断
			}
			// 不变量：连接退出前计数已完成，已读字节不会因错误而丢失
			break
		}
	}
}
```

该实现单协程对数据的消费速度可达 **40Gbps+**，CPU 占用率极低，服务端不再因应用层读取迟缓而通告 `TCP ZeroWindow`。

需要说明的是，40Gbps 是本文测试环境下的量级结论，取决于 CPU 主频、内存带宽与网卡中断分发方式；换到核心数更少或频率更低的机器上，单协程上限会随 `read` 系统调用的每字节成本同步下移。

## §4 权威计量只能取服务端实际读到的字节

很多简易测速系统在测量上行时，由客户端自行统计 `socket.write()` 的字节数除以耗时。这在存在本地发送缓冲时并不成立。

| 计量位置 | 物理含义 | 潜在误差源 |
| --- | --- | --- |
| **客户端 Socket Write** | 仅代表数据被塞入客户端操作系统本地内核发送队列（`Send-Q`） | 若测试结束时仍有 20MB 数据堆积在本地缓冲未发出，会导致测出虚高的速率 |
| **服务端 Socket Read** | **权威真实计量**：代表数据已经真正穿越物理光纤到达测速节点 | **唯一权威依据**，不受客户端本地发送队列堆积假象干扰 |

> **表 1**：两个计量点之间隔着一条链路和两级缓冲，只有服务端的读数把这部分不确定性排除在外。

**标准上行测速流程**：测试结束时，服务端向客户端回发一条权威控制报文 `UPLOAD_END`，其中携带服务端内核在稳态区间内实际读到的总有效字节数与高精度时间戳，由客户端以此计算最终上行 Goodput。

这也解释了为什么上行测速的结束时刻必须由服务端定义：客户端停止写入只说明发送侧空闲，不说明链路已经送达。

## 总结与重点回溯

回到前言提出的矛盾：上行测速的两端都在争夺同一件事——谁先把本地内存变成瓶颈。移动端如果在循环里分配，GC 与自动释放池会先于网络饱和；服务端如果在读取路径上加锁或二次拷贝，内核接收队列会先于网卡溢出。

这两处问题的解法方向相同：把可变状态移出高频路径。缓冲提前分配、只读复用，读取落在栈上、计数交给原子指令，剩下的差异只由硬件决定。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 推流循环内不得发生堆分配 | 缓冲需在启动时预分配并只读；需要动态内容时该判据不成立 | §1 | 图 2、零堆分配示例 |
| Android 掉帧源于年轻代被短期对象塞满 | 分配速率足以填满 Eden；低频分配时 GC 可吸收 | §1 | ART Concurrent Copying GC |
| iOS 内存暴涨源于 autorelease 堆积 | 释放池未及时排空；显式 pool 包裹可缓解 | §1 | Jetsam 机制 |
| 应用层读取迟缓会触发零窗口反压 | 接收缓冲有限且窗口通告生效；读得够快则不触发 | §2 | 图 3、耗时操作清单 |
| 栈缓冲加原子计数可把消费速度抬到网络到达之上 | 单连接单协程；连接数上升后需重新核算聚合吞吐 | §3 | 图 4、Sink 示例 |
| 上行速率只能以服务端读数为准 | 服务端完成计量并回传；客户端自报仅作参考 | §4 | 表 1、`UPLOAD_END` 流程 |

> **表 2**：六条判据共同约束同一条上行数据路径，任一条失守都会把瓶颈从网络推回本地内存子系统。

下一篇是[《抖动、时延与缓冲膨胀：RFC 3550 滤波与满载排队度量》](/writing/speedtest-04-jitter-bufferbloat)。方向转向时延维度：带宽充足时打游戏为什么依然卡顿，以及抖动该如何被度量。

## 参考资料

- Android ART Garbage Collection Architecture (source.android.com)
- iOS Memory Deep Dive & Jetsam Process Lifecycle (WWDC)
- TCP Flow Control & Zero-Window Notification Mechanics (RFC 793 / RFC 7323)
- 系列上一篇：[《万兆下行测速的零拷贝与高熵数据灌水》](/writing/speedtest-02-zero-copy-downlink)

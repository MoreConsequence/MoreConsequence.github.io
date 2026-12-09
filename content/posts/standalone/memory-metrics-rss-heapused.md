---
title: "RSS、heapUsed 与 GC 后保留量各回答一个内存问题"
description: "本机 Node 实验：200MB 堆内对象下 RSS 与 heapUsed 在分配、释放、GC、再分配四个阶段的行为，以及 Buffer 大对象为什么 heapUsed 永远看不到——内存监控要多路，不能只看一张表。"
publishedAt: "2026-08-19"
tags: ["性能", "Node.js", "观测", "内存"]
draft: false
featured: false
updatedAt: "2026-08-19"
---

**TL;DR：** 内存监控不能只看一个数。本机 Node 实验（堆内 200MB 数组）四阶段实测：分配时 RSS 211.3MB、heapUsed 156.3MB 同步上涨；释放引用但不触发 GC，两层都不降，垃圾仍留在堆里。

GC 之后 RSS 59.4MB、heapUsed 4.4MB，均回落 70% 以上；再分配时从归还后的水位重新申请。另一组实验更隐蔽：分配 200MB `Buffer`，RSS 涨到 247.4MB，heapUsed 却几乎不动，仅从 3.6MB 到 3.7MB。

## 前言

内存告警响起时，最常见的反应是盯着一个数字问“为什么涨了”。但 RSS、heapUsed 与 GC 后保留量回答的是三个不同层次的问题，只盯一张表必然漏掉另一部分。

本文用本机 Node 的四阶段实验与 Buffer 反例拆开三张表的职责，并给出至少两路指标、对齐 GC 时机的监控姿势。

> **核心命题卡**
> - **核心问题**：RSS、heapUsed 与 GC 后保留量各自回答哪一层内存问题，为什么只盯一张表必然漏掉另一部分。
> - **核心判断**：RSS 回答“进程吃了多少”，heapUsed 回答“V8 堆里有多少活对象”，GC 后保留量回答“还有多少没法还”；三张表各有一个主人。
> - **适用边界**：结论来自本机 Node 单进程实验，绝对数字随 Node 与引擎版本浮动；相对行为适用于同类堆内对象与堆外 Buffer 负载。
> - **跳读索引**：指标分工 → §1；四阶段实验 → §2；Buffer 反例 → §3；监控姿势 → §4；总结反查 → §末

---

![内存指标三剑客：RSS、heapUsed 与 GC 后保留量的物理意义与排查矩阵](../../../public/images/memory-metrics-rss-heapused-gc-retention-table.svg)

> **图 1**：三个指标分别锚定进程常驻页、V8 堆内活对象与回收后下界，构成一张排查矩阵。

## §1 三张表各回答一个不同层次的问题

| 指标 | 回答的问题 | 看不见的 |
| :--- | :--- | :--- |
| RSS（常驻内存） | 这个进程现在从 OS 手里占了多少物理内存 | 页缓存与共享库的归属、堆内细节 |
| heapUsed（V8 堆内活对象） | JS 对象占了多大 | Buffer 与 TypedArray 主体、原生模块、JIT 代码页 |
| GC 后保留量（GC 后 heapUsed） | 清掉垃圾后还剩多少，即“必须常驻”的下界 | 被持有的资源（文件描述符、worker）不算堆 |

> **表 1**：三张表分别锚定 OS 进程、V8 堆与回收后下界，任何一张都无法单独定位内存去向。

追问一句就能抓住区别。想证明“内存泄漏”，看 GC 后保留量的增长；想证明“Node 进程吃掉了机器”，看 RSS；想证明“这段 JS 代码本身分配了多少”，看 heapUsed。三张表各有一个主人，一份监控面板至少要两路（RSS + heapUsed），只盯 heapUsed 会漏掉最大的一块内存。

![进程内存全景物理剖析：VSS、RSS、PSS、USS 与 V8 / Go runtime 堆内存分层](../../../public/images/process-memory-rss-vs-heapused-anatomy.svg)

> **图 2**：同一进程的地址空间里，RSS 覆盖驻留物理页，heapUsed 只落在 V8 堆这一段，堆外内存与共享库不进入 heapUsed。

## §2 四阶段实验说明释放引用不等于释放内存

同进程、显式 GC、固定负载，四阶段快照（完整输出见证据目录）：

| 阶段 | RSS | heapUsed | heapTotal |
| :--- | ---: | ---: | ---: |
| 启动后 | 44.3MB | 3.6MB | 5.3MB |
| 堆内 200MB（引用中） | 211.3MB | 156.3MB | 285.9MB |
| **释放引用，未 GC** | 211.3MB | 156.3MB | 285.9MB |
| **GC 之后** | **59.4MB** | **4.4MB** | 133.3MB |
| 再分配 100MB（复用堆） | 136.1MB | 80.7MB | 209.9MB |

> **表 2**：释放引用只改变可达性，GC 与页归还才改变 RSS 和 heapUsed。

```js
// 节选：experiments/memory-metrics/mem_probe2.mjs
// 不变量：释放引用只改变可达性，不改变 RSS 或 heapUsed。
// 不变量：只有显式 GC 后，heapUsed 才给出真正的保留量。
let keep = [];
for (let i = 0; i < 200; i++) {
  keep.push(new Array(100000).fill(i)); // 约 200MB 堆内对象
}
snap("堆内 200MB(引用中)");
keep = [];          // 不变量：引用清空后，内存仍留在堆里等待 GC
snap("释放引用, 未 GC");
global.gc();        // 不变量：GC 后 heapUsed 才是保留量下界
snap("GC 之后");
```

三个必然注意的点：

1. **“释放引用”不是释放内存。** 阶段 2→3 两层都不动。堆里的垃圾只有 GC 才搬走，RSS 也只有 GC 加页归还才降。监控含义是：heapUsed 平稳增长不等于泄漏，可能是垃圾堆积且 GC 还没跑，应把问题留到 GC 后校验。
2. **GC 之后才能测“保留量”。** 本实验 GC 后 heapUsed 4.4MB，活跃对象本身极小，而 RSS 59.4MB。heapTotal 133.3MB 是“已经圈了但没用完”的部分：V8 宁可留着堆空间，以免下次分配再向 OS 要。监控里真正代表增长趋势的是 GC 后的 heapUsed，不是任意时刻的 heapUsed。
3. **再分配从归还水位起步。** 100MB 分配后 RSS 136.1MB，比 211.3MB 少约 75MB，堆高水位没有复现。若监控只记峰值 RSS，会把一次 200MB 峰值误判为常驻。

## §3 Buffer 大对象在 heapUsed 里消失是因为内存在堆外

同样是“分配 200MB”，这次用 `Buffer.alloc(1MB × 200)`：

| 阶段 | RSS | heapUsed |
| :--- | ---: | ---: |
| 启动后 | 44.4MB | 3.6MB |
| 分配 Buffer 200MB | 247.4MB | **3.7MB** |

> **表 3**：RSS 随 Buffer 分配上涨，heapUsed 几乎不动，说明主体内存在 V8 堆外。

```js
// 不变量：Buffer 的底层字节存放在 V8 堆外，heapUsed 只统计 JS 对象外壳。
const buf = Buffer.alloc(1024 * 1024);
```

heapUsed 几乎不动。原因：Node 的 `Buffer` 与 `TypedArray` 底层数据块分配在 V8 堆外（ArrayBuffer 外部内存区），heapUsed 只统计 V8 堆内的 JS 对象外壳。

这个反例的价值在于：服务里凡是用 Buffer、流或原生模块（zlib、crypto、gRPC C++ 层）的，heapUsed 会系统性低估内存。真实案例里“heapUsed 才 200MB 却 OOM”通常就是这个原因，RSS 才有资格回答“进程吃了多少”。

## §4 监控姿势要求至少两路指标并对齐采样时机

* **至少 RSS + heapUsed 两路**，GC 后保留量作为第三个可选项（`global.gc()` 显式触发，或监控框架中的 GC 后快照）。
* **heapUsed 按“GC 后”采样**，而不是任意时刻：任意时刻的 heapUsed 混着“将要回收的垃圾 + 圈了未用的 heapTotal 冗余”，趋势被噪声掩盖。
* **只看平均值的直觉在这里也失效**：峰值 RSS 是瞬间水位，增长斜率才是趋势，两个都放面板。分位数与斜率的关系见 [p99 的一次测量不可信](/writing/p99-sample-size-confidence)。
* **RSS 短期上升不用慌，长期不降才要查**：分配与 GC 往返的正常模式是 RSS 阶梯式上升又回落；如果只有上升没有回落，再看 GC 后保留量是否同步增长，那是泄漏的判别式。

```js
// 示意：两路同采；heapUsed 只在 GC 后取趋势值。
// 不变量：RSS 含堆外内存，heapUsed 只含 V8 堆内活对象。
// 不变量：任意时刻的 heapUsed 混有未回收垃圾，不能单独作为泄漏判据。
function sample() {
  const m = process.memoryUsage();
  metrics.gauge("node.rss.bytes", m.rss);
  metrics.gauge("node.heap_used.bytes", m.heapUsed);
}
```

复现：`experiments/memory-metrics/mem_probe.mjs`（Buffer 版）与 `mem_probe2.mjs`（堆内版），运行 `node --expose-gc`，原始输出与运行环境见 `evidence/memory-metrics-rss-heapused/2026-08-19-local/`。本机一次结果，绝对数字随 Node/引擎版本浮动；四阶段相对行为（释放不降、GC 骤降、再分配从低水位开始）在同类负载上稳定。

![Linux 内存释放系统调用：madvise(MADV_DONTNEED) 瞬间降 RSS vs MADV_FREE 延迟懒回收](../../../public/images/madvise-dontneed-vs-free-page-reclaim.svg)

> **图 3**：RSS 的回落取决于内核的页回收路径，MADV_DONTNEED 立即归还未用页，MADV_FREE 则延迟到内存压力出现。

## 总结与重点回溯

回到问题：内存指标不是“看哪个准”，而是“每个指标回答哪一层的问题”。RSS 回答 OS 视角的“吃了多少”，heapUsed 回答 V8 视角的“活对象多少”，GC 后保留量回答“没法还的下界”。

一次 OOM 排查的正确起点是三路并读。RSS 高而 heapUsed 低，查 Buffer、原生模块与外部内存；heapUsed 高且 GC 后也高，查真泄漏；两者都低但进程被 OOM，查堆外（线程栈、JIT、磁盘缓存）。把三张表放一个面板，比任何单指标告警规则都更早发现失血。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| :--- | :--- | :--- | :--- |
| RSS 回答进程常驻物理内存 | 含页缓存与共享库，不能定位 V8 堆内对象 | §1、§4 | 表 1 / 图 2 |
| heapUsed 只回答 V8 堆内活对象 | Buffer、TypedArray 与原生模块主体在堆外，会系统性低估 | §1、§3 | 表 3 / 图 2 |
| GC 后保留量回答无法归还的下界 | 需显式 GC 或 GC 后快照，采样频率受运行时影响 | §2、§4 | 表 2 / 图 1 |
| 释放引用不降 RSS 与 heapUsed | 只有 GC 与页归还才下降 | §2 | 表 2 |
| 再分配从归还后水位起步 | 峰值 RSS 不等于常驻内存 | §2 | 表 2 |

> **表 4**：每条判据都绑定成立前提与正文位置，避免把单机点值外推成普遍规律。

下一步可执行：给服务内存面板加 RSS、heapUsed、GC 后保留量三路，heapUsed 采样对齐 GC 后；下一次“heapUsed 涨了”的告警，先回答它是垃圾、保留量还是 Buffer，再决定是否动手。

## 参考资料

- [Node.js process.memoryUsage() 文档](https://nodejs.org/api/process.html#process_process_memoryusage)
- 本仓库实验：`experiments/memory-metrics/`（mem_probe.mjs / mem_probe2.mjs）；原始输出：`evidence/memory-metrics-rss-heapused/2026-08-19-local/`

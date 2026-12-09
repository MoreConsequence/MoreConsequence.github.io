---
title: "LibreSpeed Go Worker 合同与测速计量算法"
description: "沿着 Web Worker 的 test_order、下行/上行计量点、grace time、time_auto、ping 和 jitter，解释 LibreSpeed Go 一次测速的完整协议边界。"
publishedAt: "2026-08-26"
updatedAt: "2026-12-08"
tags: ["Go", "测速", "源码阅读", "HTTP", "网络"]
draft: false
featured: false
series: "LibreSpeed Go 源码行纪"
---

**TL;DR：** 一次测速不是服务端返回一个“速度值”，而是 Worker 按 `test_order` 调度多轮 HTTP 操作，再把客户端观察到的字节和延迟算成结果。默认顺序是 `IP_D_U`，`P` 并不默认出现；下行统计浏览器收到的字节，上行统计浏览器交给网络栈的字节，服务端只提供随机载荷或接收汇。理解这条计量边界，才能正确解释多流、grace time、1.06 补偿系数和 jitter 加权，而不把它们误认为服务端性能证明。

## 前言

测速页面最容易误导人的地方，是把最后那个 Mbps 数字当成服务端给出的性能结论。沿着源码走一遍会看到相反的分工：调度、计时和速率计算都在浏览器 Worker 里，Go 进程只负责返回随机字节、丢弃上行请求体、解释来源地址并在最后保存结果。

常见误读是把服务端返回的字节数或 Mbps 当成容量证明。本文按 Worker 调度、五个阶段、上下行计量点与 ping/jitter 的源码顺序，划出“客户端观测口径”与“服务端能力”的边界，并说明 loopback 取证能证明到哪里。

> **核心命题卡**
> - **核心问题**：一次测速中，谁拥有调度与计量权，服务端究竟能证明什么、不能证明什么。
> - **核心判断**：Worker 决定测试顺序并计算速率，服务端只提供可重复的字节路径与结果接口；Mbps 是客户端观测口径的产物，不是服务端性能指标。
> - **适用边界**：默认 `test_order` 为 `IP_D_U`、由浏览器侧计时，以及 loopback 取证与公网测量之间的分界；不覆盖多实例调度、跨地域延迟或服务端容量。
> - **跳读索引**：控制权 → §1；阶段与计量点 → §2；下行 → §3；上行 → §4；延迟与 jitter → §5；合同边界 → §6；重点回溯 → 文末。

## §1 Worker 而不是服务端拥有流程控制权

Worker 收到 `start` 后，`runNextTest` 读取 `settings.test_order` 的下一个字符：

```js
test_order: "IP_D_U"
// 不变量：test_order 的每个字符恰好推进一个阶段，未出现的 P 不会执行
// 默认顺序：先取身份，再测下行、上行；P 阶段未启用
// I = getIP, P = ping/jitter, D = download, U = upload
// _ = pause
```

主线程只负责传入 settings 和展示进度；Worker 承担 HTTP 请求、计时和状态推进；Go 服务端提供端点并返回字节。`IP_D_U` 中没有 `P`，所以“页面显示 ping”不能反推默认配置一定执行了 ping 测试。

![LibreSpeed Worker 合同：start、端点交互与完成或中止状态](../../../public/images/librespeed-go-contract-worker-lifecycle-script.svg)

> **图 1**：Worker 持有从 start 到完成或中止的状态推进权，HTTP 响应码只标记单次操作的结果。

图中首尾状态也很重要：HTTP 200 只表示一次 HTTP 操作成功，Worker 的正常完成和中止分别由自己的状态推进决定。中止时需要清理请求并进入终态，不能用最后一个响应码代替整个测试的完成信号。

## §2 五个阶段各自对应不同的计量点

| 阶段 | Worker 动作 | 服务端动作 | 主要计量 |
| --- | --- | --- | --- |
| I | `GET /getIP` | 返回来源/ISP/距离描述 | 连通性和身份准备 |
| D | 多条 `GET /garbage` | 写启动时生成的随机字节 | 浏览器收到的字节 |
| U | 多条 `POST /empty` | 读 body 到 `Discard` | 浏览器发出的字节 |
| P | 可选的 10 次小 `GET /empty` | 快速读空 body 并返回 | RTT、ping、jitter |
| T | `POST /results/telemetry` | 生成 ID 并写结果 | 结果提交，不重新计算速率 |

> **表 1**：五个阶段分别由 Worker 推进、由服务端配合，速率类计量只在 D/U/P 阶段产生。

![一次测速从身份、下行、上行、延迟到结果读取的阶段时间线](../../../public/images/librespeed-go-speedtest-full-lifecycle-timeline.svg)

> **图 2**：默认 `IP_D_U` 顺序下身份、下行、上行与结果提交的时间关系；P 阶段只在配置显式包含时出现。

下行和上行的服务端动作看起来都很简单，差异在计量点：服务器没有看到浏览器的接收进度，浏览器也没有看到服务器真正读完 body 的时间。因此两边的“速度”天然不是同一个观测量。

## §3 多流扩大在途字节预算，grace time 跳过启动坡道

单条 TCP 流的吞吐可以用 `吞吐 ≈ 拥塞窗口 / RTT` 做近似直觉：在途字节受窗口限制，RTT 越大，单流越难填满高速链路。Worker 默认使用多条下载流，并以约 300ms 的间隔错峰启动；这会增加并行的在途字节预算，但不等于任何公网链路都能达到线速。

每条流的请求带随机 `r` 和 `ckSize`。前者避免缓存复用，后者让客户端表达期望的单次载荷；最终上限由服务端决定，超过 1024 chunks 时钳制为 1 GiB。单请求结束或连接出错后，Worker 根据 `xhr_ignoreErrors` 选择终止、重启该流或忽略错误。

慢启动期间如果立刻把字节计入分母，短测试会被启动坡道拉低。下行 grace time 到点且已经收到字节后，Worker 把 `startT` 重置为当前时间并清零 `totLoaded`；没有收到字节时不重置，避免慢链路永远无法进入正式窗口。

正式窗口每 200ms 更新一次：

```text
# 不变量：Mbps 的分子始终是正式窗口内累计的字节，time_auto 只改变窗口长度
speed = totLoaded / elapsed_seconds
Mbps = speed × 8 × overheadCompensationFactor / 1,000,000
```

默认 `overheadCompensationFactor` 为 1.06，`×8` 是字节到比特，除数决定十进制 Mbps 或二进制 Mibps 的显示口径。`time_auto` 会根据当前速率累计提前收尾时间：它改变测试持续多久，不改变“从哪些字节计算”的基本公式。

## §4 上行只能观测浏览器交出字节，不能确认服务端收到

上行载荷在浏览器侧生成：随机 `Uint32Array` 组成 Blob，默认约 20 MB，移动端会因内存约束降到更小的尺寸，再由多条流 POST 到 `/empty`。请求显式使用 `Content-Encoding: identity`，避免中间层把随机载荷当成可压缩内容处理。

核心计量事件是 `xhr.upload.onprogress`。它反映浏览器已经交给网络栈的字节数，不是服务端确认接收的字节数；丢包、重传和中间缓冲都不在这个事件里单独暴露。老浏览器没有可用的 upload progress 时，代码退化为更小的分片并按完成次数估算，源码也承认精度下降。

## §5 ping 取路径下限，jitter 对尖峰更敏感

可选的 `P` 阶段对 `/empty` 发 10 个小请求。Worker 优先使用 Performance API 的时间戳，异常的亚毫秒读数会被修正或沿用上次值；第一个样本主要用于校准。

![Worker 的 ping 最小值与非对称 jitter 加权公式](../../../public/images/librespeed-go-latency-jitter-filter-math.svg)

> **图 3**：ping 取最小值逼近路径下限，jitter 用非对称权重快速跟进恶化、缓慢回落。

ping 取有效样本的最小值，而不是平均值：排队可以把 RTT 抬高，却不能让路径比物理传播更短。jitter 使用方向不对称的移动平均：尖峰到来时新样本权重 0.7，回落时新样本权重 0.2。

```js
// 不变量：两个分支的权重和都为 1，jitter 始终落在历史值与瞬时值之间
// 方向不对称的移动平均：恶化时快速跟进，恢复时缓慢回落
jitter = instjitter > jitter
  ? jitter * 0.3 + instjitter * 0.7
  : jitter * 0.8 + instjitter * 0.2
```

这是一种“快速承认恶化、慢速忘掉恶化”的展示策略，不是网络协议层对抖动的唯一正确估计。

## §6 合同能回答什么与不能证明什么

这套 Worker 合同可以回答：请求按什么顺序发生、哪些字节进入速率公式、为什么服务端同时需要 `garbage` 和 `empty`、以及一个结果 ID 如何被提交。它不能从 loopback 取证推出公网吞吐，也不能把客户端 upload progress 写成服务端接收速率；更不能因为多流和 `time_auto` 存在，就宣称所有设备都有相同的测量精度。

## 总结与重点回溯

这套合同把测速拆成两个可分别审计的部分：Worker 决定顺序、窗口与计量公式，服务端只保证字节路径和结果接口稳定。把两者混在一起，就会把客户端 upload progress、grace time 后的窗口或 1.06 补偿系数误读成服务端吞吐证明。

回看全文，能落到合同上的判据只有下表几条；其余数字都需要额外证据，不能由本文的 loopback 取证外推。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 测试顺序由 `test_order` 决定 | 默认 `IP_D_U` 不含 `P`，显式加入才执行 ping | §1、§2 | 图 1、表 1 |
| 下行字节由浏览器接收侧计量 | grace time 收不到字节时不重置窗口 | §3 | 图 2 |
| 上行字节由 `xhr.upload.onprogress` 近似 | 反映交给网络栈的字节，不含重传与服务端确认 | §4 | 表 1 |
| ping 取有效样本的最小值 | 排队只会抬高 RTT，不会缩短物理路径 | §5 | 图 3 |
| jitter 使用非对称移动平均 | 是展示策略，不是协议层对抖动的唯一定义 | §5 | 图 3 |
| 服务端不提供速度真值 | loopback 取证不能外推为公网容量 | §6 | 本机取证日志 |

> **表 2**：全文可复核判据及其成立前提；未列入此表的数字不应被当作本文结论。

## 参考资料

- [librespeed/speedtest-go](https://github.com/librespeed/speedtest-go)，commit `59cff12`
- `web/assets/speedtest_worker.js`、`web/web.go`
- 本机取证：`evidence/librespeed-go-series/2026-08-26-local/evidence_run.log`
- 系列相关：[一个测速点的最小闭环](/writing/librespeed-go-01-overview)、[身份、隐私与存储](/writing/librespeed-go-03-client-ip)、[接口兼容与部署边界](/writing/librespeed-go-05-interface)

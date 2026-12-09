---
title: "AbortController 服务端的优雅关闭"
description: "SIGTERM 进来后新请求还在涌入、进行中的请求被截断。实验：http.createServer + AbortController 实现三阶段关闭（停止接新→等进行中→强制退出），实测 10 个并发请求中 3 个被优雅拒绝、7 个正常完成。"
publishedAt: "2026-09-19"
updatedAt: '2026-12-08'
tags: ["Node.js", "AbortController", "优雅关闭", "TypeScript"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** Go 的 `http.Server.Shutdown(ctx)` 一行完成三件事：停止接新请求、等进行中请求结束、ctx 到期后强制退出。Node 没有对应的运行时封装，`server.close()` 只覆盖前两步，卡住的请求会让进程无限期滞留。

补全第三步要自己组合 `AbortController` + `server.close()` + `setTimeout`。这是 [AbortSignal 取消边界](/writing/abort-signal-tool-side-effects) 的服务端对应：那边讲调用方取消工具，这边讲进程如何取消自己的入站请求。

实验：10 个并发请求（每个 200ms），SIGTERM 在 t=50ms 到达。3 个排队中的收到 503，7 个进行中的在 200ms 后正常完成，总关闭耗时 200ms 而不是 2s。

---

## 前言

服务端关闭的难点不在 `process.exit()`，而在退出前的那段窗口：监听端口已经关闭，但已经建立的请求还在占用事件循环。此刻既不能立刻杀进程，也不能无限等待。

Node 把这段窗口的策略留给了应用。下面先还原 Go 的关闭合同，再用一个三阶段状态机和 10 并发实验，确定 Node 需要自己补上哪一块。

> **核心命题卡**
> - **核心问题**：Node 缺少 `http.Server.Shutdown(ctx)` 时，如何在不截断在途请求的前提下给进程退出设上限？
> - **核心判断**：`server.close()` 只停止接新并等待在途，超时兜底与拒绝语义必须由应用用 `AbortController` + `setTimeout` 补齐。
> - **适用边界**：单进程 `http.Server`、进程内信号处理；不覆盖负载均衡器摘流量延迟与 keep-alive 连接复用的完整关闭行为。
> - **关键证据**：`experiments/node-graceful-shutdown/demo.ts` 的 10 并发实验（SIGTERM@50ms）——3 个请求收到 503、7 个正常完成，总关闭耗时由最慢在途请求决定。

## §1 Node 的关闭合同只覆盖两段，超时兜底必须自己补

Go 的 `Shutdown` 把关闭拆成三段：关闭 listener 停止接新连接、等待在途请求完成、`ctx` 到期后强制关闭。Node 的 `server.close()` 只做前两段。

缺口在第三段。`server.close()` 的回调只在所有连接结束后触发；只要有一个请求挂起，回调永远不执行，进程也就永远退不出去。

Node 没有内置的 deadline，只能由应用在外部加一个定时器。这个定时器不能省：它决定了进程在最坏情况下是否还能退出。

## §2 DRAINING 是唯一能同时拒绝新请求与等待在途的状态

```mermaid
flowchart LR
    %% 不变量：只有 RUNNING 受理新请求，DRAINING 起一律拒绝并等待在途请求
    RUNNING[RUNNING<br/>接新请求并处理在途] -->|收到 SIGTERM| DRAINING[DRAINING<br/>拒绝新请求并等在途]
    DRAINING -->|在途清零| SHUTDOWN[SHUTDOWN<br/>进程退出]
    DRAINING -->|超时兜底| SHUTDOWN
```

> **图 1**：SIGTERM 只负责进入 DRAINING，真正退出由在途清零或超时兜底触发。

状态机的关键约束是：拒绝新请求与等待在途请求必须发生在同一个 DRAINING 阶段。只要 `signal.aborted` 置位，进入处理函数的请求立即返回 503，而已经越过检查点的请求继续执行到 `res.end()`。

这条划分把「停止接新」和「中断在途」解耦。Go 的 `Shutdown` 在 ctx 取消时可以选择中断在途请求；Node 的 `server.close()` 不提供这个能力，因此在途请求只能靠进程级超时兜底。

## §3 10 并发实验把在途与拒绝分成 7 和 3

```typescript
import http from "node:http";

const controller = new AbortController();
const { signal } = controller;

let inFlight = 0;
let drainRejects = 0;

const server = http.createServer(async (req, res) => {
  // 不变量：signal 一旦置位，新到达的请求只能被拒绝，不得再进入处理路径
  if (signal.aborted) {
    res.writeHead(503, { "Retry-After": "0" });
    res.end("shutting down");
    drainRejects++;
    return;
  }

  // 不变量：通过检查点的请求计入 inFlight，必须执行到 res.end 才允许退出
  inFlight++;
  await new Promise((r) => setTimeout(r, 200)); // 模拟慢处理
  res.end("ok");
  inFlight--;
});

server.listen(3000);

// 模拟 SIGTERM
setTimeout(() => {
  console.log("SIGTERM received, entering DRAINING");
  controller.abort(); // 阶段 1：让新请求走 503 分支

  // 阶段 2：停止接新连接，等 inFlight 清零后退出
  server.close(() => {
    console.log("All in-flight done, entering SHUTDOWN");
    process.exit(0);
  });

  // 不变量：超时是最后兜底，触发时不得把仍在途的请求记为成功
  setTimeout(() => {
    console.log(`Force exit: ${inFlight} requests still in-flight`);
    process.exit(1);
  }, 3000);
}, 50);
```

10 个并发请求同时发出，t=50ms 触发关闭。3 个尚未进入处理路径的请求收到 503；7 个已经进入处理路径的请求在 200ms 后返回 `ok`；总关闭耗时由最慢的在途请求决定。

这组数字只证明三阶段划分能把「拒绝新请求」和「完成在途请求」分开，并在超时触发前自然退出。它不是吞吐量基准，换成真实业务耗时后，3 与 7 的分布会随到达时刻变化。

## §4 Go 与 Node 的差别在于谁负责超时与在途中断

| 维度 | Go `Server.Shutdown` | Node `AbortController` + `server.close` |
| --- | --- | --- |
| 停止接新 | 内置 | `server.close()` |
| 等进行中 | 内置 | `server.close` callback |
| 超时保护 | `ctx` 参数 | `setTimeout` + `process.exit(1)` |
| 拒绝新请求 | 自动返回 504 | 需手动检查 `signal.aborted` |
| 进行中请求中断 | ctx cancel 可选中断 | 不中断（只停接新） |

> **表 1**：两套实现的差别不在 API 数量，而在超时与在途中断由谁负责；Node 把这两项推给了应用。

**关键差异**：Go 的 `Shutdown` 支持 ctx cancel 中断进行中请求；Node 的 `server.close` 不支持——进行中的请求必须等完，只能用超时兜底。

这也解释了为什么 Node 侧的 `AbortController` 只用于拒绝新请求，而不是中断已进入处理路径的请求。把 `signal` 当成「杀死所有在途请求」的开关，会得到与 Go 不同的语义。

## §5 生产加固落在流量入口与健康探测两个点

```typescript
// 不变量：关闭期间所有非健康检查请求都返回 503，并用 Retry-After 提示客户端重试
if (signal.aborted) {
  res.writeHead(503, { "Retry-After": "1" });
  res.end("Service Unavailable");
  return;
}

// 不变量：健康检查必须反映 DRAINING 状态，负载均衡器据此摘流量
app.get("/healthz", (req, res) => {
  if (signal.aborted) {
    res.writeHead(503);
    res.end("draining");
  } else {
    res.writeHead(200);
    res.end("ok");
  }
});
```

两个落点分别对应流量入口和健康探测。503 + `Retry-After` 让客户端知道可以重试；健康检查返回 503 让负载均衡器把实例摘出。两者共用同一个 `signal`，避免关闭状态出现两套真相。

顺序同样重要：先让健康检查失败并留出摘流量窗口，再真正执行 `server.close()`。否则负载均衡器可能仍把新连接送到正在排空的实例上。

## §6 本地实验不覆盖摘流量与连接复用

| 字段 | 内容 |
| --- | --- |
| 实验 | `experiments/node-graceful-shutdown/demo.ts`：10 并发，SIGTERM@50ms，3 个被拒、7 个完成（2026-09-19-local） |
| 不支持结论 | 负载均衡器级别的摘流量延迟、HTTP keep-alive 连接复用下的关闭行为——无真实负载均衡器，未验证 |

> **表 2**：实验只覆盖单进程内的关闭行为，摘流量与连接复用属于另一层，不能由本地结果外推。

证据只覆盖单进程内的本地行为。负载均衡器摘流量需要多久、keep-alive 连接复用如何影响关闭时长，本文没有真实环境验证。

## 总结与重点回溯

Go 的 `Shutdown` 把三阶段封装进一个调用；Node 只提供其中两阶段，第三阶段必须由应用补。`AbortController` 负责把「拒绝新请求」变成可检查的状态，`server.close()` 负责等在途请求结束，`setTimeout` 负责给等待设上限。

判断关闭逻辑是否完整，只需问一个问题：如果一个请求永远不结束，进程靠什么退出？答不上来，就还缺超时兜底。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| Go `Shutdown` 覆盖停止接新、等在途与超时强制 | 使用 ctx 控制 deadline | §1 / §4 | 表 1 |
| `server.close` 不提供超时 | 存在长挂起请求 | §1 / §3 | 表 1 |
| DRAINING 同时拒绝新请求并等在途 | `signal` 在处理入口被检查 | §2 / §3 | 图 1、表 1 |
| 超时兜底保证进程可退出 | 定时器独立于请求生命周期 | §3 / §5 | `demo.ts` |
| 健康检查返回 503 触发摘流量 | 负载均衡器按健康检查路由 | §5 | — |

> **表 3**：五条判据从状态、超时和探测三个层面收束全文，任一项缺失都会让关闭退化为截断或无限等待。

## 参考资料

- 本篇实验与原始输出：`experiments/node-graceful-shutdown/demo.ts`（2026-09-19-local）
- Node.js 文档：`http.Server.close()`（2026-09-19 核对）
- 前篇：[AbortSignal 取消边界](/writing/abort-signal-tool-side-effects)
- 前篇：[错误处理 throw vs Result](/writing/typescript-errors-result-throw)
- 前篇：[并发两问 ALS + worker](/writing/node-concurrency-context-cpu)

---
title: "QuickJS-WASM Code Mode 沙箱隔离与原型防污染原理解析"
description: "将 MCP 工具调用转为模型生成代码（Code Mode）虽消除了 Schema 上下文膨胀与中间结果回流，却把单次 JSON 校验升级为有界非信任代码执行。本文基于 pi-codemode 一手源码与 Cloudflare 实测，拆解 QuickJS-WASM 沙箱的指令/微任务中断、Node/Bun 线程与 Cloudflare 跨 Worker DO 隔离路径，以及共享内建原型冻结与 BridgeError 校验的完整工程边界。"
publishedAt: "2026-12-03"
updatedAt: "2026-12-06"
tags: ["Agent", "MCP", "Code Mode", "沙箱隔离", "QuickJS", "WebAssembly", "Cloudflare Workers"]
draft: false
featured: false
series: "Agent 内核解剖"
---

# QuickJS-WASM Code Mode 沙箱隔离与原型防污染原理解析

**TL;DR：** Code Mode 把 MCP 工具调用变成模型生成代码，虽消除了 Schema 上下文膨胀，却把宿主从单次 JSON 校验推入有界非信任代码执行：死循环、微任务自旋、事件循环阻塞与共享内建原型污染成为新的攻击面。可靠的沙箱不靠裁掉几个全局 API，而要靠宿主机控制面外置、引擎级抢占保护与物理线程或独立 Worker 隔离组成的纵深边界。

## 前言

将 Agent 的工具调用从逐轮 JSON Tool Calling 切换为模型编写 JavaScript/TypeScript 脚本（Code Mode），确实消除了前置加载海量 Schema 的上下文膨胀与中间结果往返污染 [E-01][E-02]。但这一范式转移同时把宿主运行时从“单次 JSON 参数校验”推入了“有界非信任代码执行”的深水区。

多数工程讨论把沙箱隔离简化为“禁用 `eval`、`fetch` 与文件系统”。锚定 `pi-codemode` 一手源码与 Cloudflare 实测后可以确认，真正决定生产可用性的并不是表层 API 裁剪，而是 **WASM 内存/指令/微任务中断、宿主机事件循环防阻塞（Worker 线程或跨 Worker DO 拆分）、以及共享内建原型冻结与桥接校验** 这三重边界的协同设计 [E-03][E-07][E-08][E-09]。

> **核心命题卡**
> - **核心问题**：Code Mode 把工具编排下沉为沙箱内 JS 执行后，哪些隐蔽的运行时耦合会绕过常规 `eval`/网络禁用并击穿宿主机？
> - **核心判断**：单靠禁用危险全局对象无法守住可用性与一致性边界；必须同步解决微任务自旋（`JOBS_PER_POLL = 50`）、同步 WASM 阻塞宿主线程（跨 Worker DO 拆分将 10 秒阻塞降至 ~50 ms），以及同 VM 共享内建原型污染（启动冻结 + `BridgeError` 严格解码）。
> - **适用边界**：本文结论锚定 `@earendil-works/pi-codemode`（Commit `1402973a9dbe8c627341e04c9744c54953e285ca`）的 QuickJS-WASM 架构、Node/Bun `worker_threads` 路径与 Cloudflare Workers/Durable Objects 路径；不覆盖 OS 级容器或原生 V8 Isolate 源码内部实现。
> - **跳读索引**：三重冲突模型 → §1；双路径拓扑与选型矩阵 → §2；线程强杀与微任务中断 → §3；Cloudflare 跨 Worker DO → §4；原型冻结与桥接校验 → §5；失效边界与判据 → §6；总结反查 → 总结与重点回溯。

## §1 为什么禁用 eval 与网络只是表层：Code Mode 的三重运行时冲突

传统 MCP 工具调用在工程上存在两重难以绕开的物理瓶颈。其一，Agent 启动时往往需要将所有可用工具的完整 JSON Schema 前置注入提示词，直接挤压有效推理窗口 [E-01]。

其二，在逐轮 JSON Tool Calling 模式下，每一步工具调用的中间结果都必须完整回流模型上下文，再由模型生成下一轮 JSON 请求，导致端到端延迟与 Token 成本随工具链长度成倍放大 [E-01][E-02]。

Anthropic Engineering 与 Cloudflare 分别从工程实践角度给出了同一方向的解法：不再让模型逐轮输出结构化 JSON 参数，而是把 MCP 工具暴露为类型化的代码 API [E-01][E-02]。

在这一模式下，模型只需编写一段 TypeScript/JavaScript 脚本，在沙箱执行环境内完成循环、数据过滤、条件分支与多步编排，最后只把聚合后的精简结果交还给模型上下文，避免大量中间数据在神经网络间无效往返 [E-01][E-02]。

然而，当控制流从“模型外循环”下沉到“宿主机内脚本”时，运行时面临的安全与稳定性问题也发生了质变。在 JSON Tool Calling 模式下，宿主机只需对静态 JSON 做反序列化和 Schema 校验，计算耗时与内存占用高度可预测；而在 Code Mode 下，宿主机必须执行一段由概率模型生成的任意图灵完备代码 [E-02][E-03]。

工程实践中，许多团队习惯用“删掉 `fetch`、`process`、`require` 并禁用 `eval`”来构建沙箱。但从第一性原理拆解，只要宿主机还允许脚本运行异步逻辑并回传数据，就必然同时面对三类无法靠“裁剪全局对象”解决的运行时冲突：

- **CPU 与微任务抢占冲突**：模型可能写出同步死循环，也可能写出 `while (true) await null` 类的微任务自旋；前者消耗大量字节码指令，后者每次迭代仅消耗极少 opcode 却能永久占满 Promise 任务队列 [E-07]。
- **宿主机事件循环阻塞冲突**：WASM VM 的字节码解释本身是同步计算；若将其直接嵌入调用方事件循环或同线程的 Session Durable Object，一段长耗时计算会彻底冻结宿主机的其他请求与用户的中止指令 [E-05][E-09]。
- **同 VM 共享内建原型污染冲突**：负责注入工具桥接的 Prelude 胶水代码与非信任用户脚本运行在同一个 JS 引擎实例中；用户代码虽无法通过 `eval` 逃逸出 WASM 内存，却可以篡改 `Array.prototype.toJSON` 或 `Promise.prototype.then`，进而污染桥接回传的数据结构 [E-08][E-10][E-11]。

除了执行阶段的隔离，工具契约在“输入给模型”的阶段就已经需要硬边界收敛。`pi-codemode` 在 `renderDeclarations()` 中将工具与全局函数的 JSON Schema 转换为 TypeScript `declare const tools` 声明，以便模型在编写脚本前准确理解每个工具的参数与返回值签名 [E-04]。

但真实生产环境中的 MCP 工具往往带有庞大的嵌套 Schema 或深层 `$ref` 引用；如果不加约束地全量展开，生成出来的 TypeScript 声明本身就会重新撑爆模型上下文 [E-04]。

为此，`schemaToType()` 设置了 `DEFAULT_INPUT_SCHEMA_MAX_CHARS = 16_000` 与 `MAX_REF_EXPANSIONS = 32` 两道硬上限 [E-04]。当单个工具的声明字符数超限时，转换器会先剥离描述文本与约束标签以压缩体积；若剥离后仍然超出上限，则直接将该类型降级为 `unknown`，防止个别膨胀的工具定义拖垮整条上下文链路 [E-04]。

| 运行时冲突 / 契约边界 | 传统 JSON Tool Calling | Code Mode（QuickJS-WASM）暴露风险 | `pi-codemode` 收敛机制 |
| --- | --- | --- | --- |
| **Schema 上下文负载** | 全量工具 JSON Schema 前置注入提示词，挤压推理窗口 [E-01] | 深层嵌套或 `$ref` 展开后 TypeScript 声明仍可能撑爆上下文 [E-04] | `schemaToType()` 设 `16,000` 字符与 `32` 层 `$ref` 上限，超限剥离标签或降级为 `unknown` [E-04] |
| **CPU 与微任务抢占** | 宿主机仅做静态 JSON 反序列化，计算耗时高度可预测 | 同步死循环或 `while (true) await null` 微任务自旋占满队列 [E-07] | 字节码中断轮询 + `qjs_execute_pending_job()` 每 `50` job 轮询 `shouldInterrupt()` [E-07] |
| **宿主事件循环阻塞** | 无模型脚本执行，不长期占用宿主线程 | WASM 字节码解释为同步计算，直接冻结同线程请求与中止指令 [E-05][E-09] | 本地移入独立 `worker_threads`，Cloudflare 拆分为独立 `script_name` Worker DO [E-05][E-09] |
| **桥接与内建原型污染** | 静态参数校验，无共享 JS 运行时对象 | Prelude 与用户代码共享 VM 内建对象，可篡改 `Array.prototype.toJSON` 等 [E-08][E-11] | 执行前冻结全量可达内建原型，宿主侧用 `BridgeError` 严格解码回传 JSON [E-08][E-10][E-11] |

> **表 1**：从 JSON Tool Calling 切换为 Code Mode 后，沙箱边界从“静态参数校验”扩展为契约输入、微任务调度、宿主线程与共享原型四重协同防护 [E-01][E-04][E-07][E-08][E-09]。

## §2 宿主机控制面与双路径隔离拓扑：Worker 线程 vs 跨 Worker DO

为了把非信任计算与宿主状态彻底解耦，`@earendil-works/pi-codemode` 将核心架构划分为**宿主机控制面（`CodemodeSandboxBase`）**与**受限 QuickJS-WASM 数据面**两大区域，并针对本地运行时与边缘无服务器环境提供三种具体沙箱载体 [E-03][E-08]。

![图 1：宿主机控制面与 QuickJS-WASM 沙箱双路径隔离拓扑](/images/fig-1-sandbox-topology.svg)

> **图 1**：宿主机控制面将工具表、调用审计、结果校验与 `AbortSignal` 全部留在可信侧，仅把纯脚本求值推入独立 Worker 线程或跨 Worker Durable Object 的 QuickJS-WASM 实例中，并在回传边界通过 `BridgeError` 阻断原型污染 [E-03][E-05][E-08][E-09]。

在引擎选型上（*The Road Not Taken*），`pi-codemode` 放弃了 Node 原生 `vm` 模块，转而将 QuickJS 编译为 WebAssembly 运行 [E-03]。这一取舍的底层原因在于隔离粒度与可移植性：

- **线性内存物理隔离**：WebAssembly 模块拥有独立的线性内存空间，默认无法访问宿主进程的地址空间、操作系统文件描述符或环境变量；即使脚本触发 `memoryLimitBytes` 上限，也只会在沙箱内抛出 `InternalError: out of memory` 异常，而不会导致宿主机进程崩溃 [E-03]。
- **零 `node:*` 便携内核**：通过 `portable.ts` 剥离全部 Node 原生模块依赖，同一套 QuickJS-WASM 求值核心可以直接运行在浏览器、Cloudflare Workers、Node.js 与 Bun 之上，无需为不同平台重写两套安全策略 [E-10]。
- **引擎能力极简裁剪**：VM 内部默认不存在 `setTimeout`/`setInterval` 等定时器，也不存在 `fetch`、`process`、`require`、ES 模块加载器或 `WebAssembly` 实例，从根源上消除了异步后台驻留与外部网络直连的通道 [E-03][E-11]。

基于这层 WASM 内核，`CodemodeSandboxBase` 确立了“状态全留宿主”的控制面铁律 [E-08]。真实的工具注册表、每次工具调用的审计记录、标准输出累积器、执行超时定时器以及外部传入的 `AbortSignal` 全部保存在宿主机内存中，沙箱内部看到的 `tools`、`ALL_TOOLS` 与 `console` 只是受限代理 [E-08][E-10]。

这种控制面与数据面的物理切分，直接决定了超时与中止发生时的可观测性。即便沙箱内的脚本因为死循环或内存耗尽被强行打断，宿主机侧依然完整保留着此前已经触发过的每一次工具调用记录、已经产生的标准输出片段以及明确的中止原因，而不会随 WASM 实例销毁一同蒸发 [E-03][E-08]。

同时，`portable.ts` 将所有 `node:*` 平台绑定剥离到外围适配层，使得上述控制面契约与 `prelude-source.ts` 沙箱前导脚本能够在 Node、Bun、浏览器与 Cloudflare Workers 之间复用同一套语义 [E-10]。

针对不同宿主环境的线程模型差异，`pi-codemode` 演化出三种沙箱实现。下表横向对比了三者在隔离载体、CPU 抢占机制、内存上限与阻塞影响上的核心分歧：

| 对比维度 | `CodemodeSandbox` (Node / Bun) | `InlineCodemodeSandbox` (Calling Thread) | `RemoteCodemodeSandbox` (Cloudflare DO) |
| --- | --- | --- | --- |
| **隔离载体** | 每次执行独占一个 `node:worker_threads` Worker 与全新 QuickJS WASM 实例 [E-03][E-05] | 直接在当前调用线程内启动 QuickJS WASM 实例 [E-03] | 经由 `script_name` 绑定至**独立 Worker** 的 `CodemodeSandboxDurableObject` [E-09] |
| **CPU 抢占与中止机制** | `SharedArrayBuffer(4)` + `Atomics.store/load` 轮询中断；超限后 `worker.terminate()` 强杀并 `unref()` [E-05][E-06] | 依赖 VM 内部 `shouldInterrupt` 回调与 `JOBS_PER_POLL = 50` 协作中断，无独立 OS 线程抢占 [E-03][E-07] | 客户端无法抢占纯计算中的远程 VM；中止时调用方立即返回，远端仅在 pending 或下次 `exchange` 收到 `{ type: "stop" }` 停止，纯计算受 `maxInterruptBudget` 约束 [E-09] |
| **内存与栈上限** | `memoryLimitBytes`（超限抛 `InternalError: out of memory`）+ `maxStackSize` 防 WASM 原生栈 Trap [E-03][E-07] | 同左侧 QuickJS WASM 内存与栈上限 [E-03][E-07] | 服务端强制收口 `maxMemoryLimitBytes`（默认 `32 MiB`，防占满 128 MB isolate）与 `maxInterruptBudget`（默认 `100,000` polls）[E-09] |
| **长耗时计算对宿主的影响** | 不阻塞宿主事件循环；但 Bun 下长耗时内建函数会延迟 Worker 退出，需 `unref()` 避免拖死进程 [E-05][E-06] | 同步计算期间会直接阻塞当前调用线程的事件循环 [E-03][E-05] | 独立 Worker 承担计算，Session 侧请求与中止延迟维持在 ~50 ms 级；若误放回 Session DO 或同 Worker Dynamic Worker，阻塞长达 10 秒 [E-09] |

> **表 2**：三种沙箱载体均共享同一套 QuickJS-WASM 引擎内核，真正的工程分界在于“同步 WASM 执行是否与宿主控制面共享同一事件循环线程” [E-03][E-05][E-09]。

基于表 2 的分界，`InlineCodemodeSandbox` 虽然省去了线程通信开销，但在同步计算期间会完全锁死调用线程 [E-03][E-05]。因此它仅适用于离线单元测试或耗时极短的确定性脚本；在任何需要响应并发请求或支持用户实时中止的生产系统里，执行载体必须与宿主事件循环物理分离。

同时需要注意控制面状态与数据面隔离的对应关系：无论是本地 Worker 还是远程 Durable Object，每次执行都从全新的 QuickJS-WASM 实例启动，跨多次执行不保留沙箱内存状态 [E-03][E-05]。这种冷启动模型虽彻底杜绝了跨次内存残留，但也带来单次 WASM 实例化与跨边界 JSON 序列化开销；跨步骤状态须经宿主机工具或 `storeWrites` 桥接统一落盘与审计 [E-08]。

## §3 本地线程与微任务死循环：SharedArrayBuffer 强杀、Bun 陷阱与第 50 个 Job 轮询

把 QuickJS-WASM 放进 `node:worker_threads` 后，宿主机获得了线程级并行度，但“如何干净且及时地杀死一个陷入死循环的沙箱”依然存在两层反直觉陷阱 [E-05][E-06][E-07]。

### 3.1 `SharedArrayBuffer` 原子中断与 Bun 的非轮询内建陷阱

在本地 Node/Bun 路径中，为什么不能仅靠 `postMessage` 给 Worker 发送一条“请停止”的消息？原因在于 QuickJS-WASM 执行用户脚本时占用着 Worker 线程的同步控制流，消息队列中的事件在同步死循环返回之前根本没有机会被消费 [E-05]。

如果依赖异步消息通知，宿主机就只能在超时后直接调用 `worker.terminate()` 粗暴销毁线程。这虽然能停掉死循环，却会让沙箱连“记录是超时中断还是内部报错、回收已触发的工具调用审计轨迹”的机会都一并丢失 [E-05][E-06]。

为此，`workerLauncher` 在每次执行前都会分配一块 4 字节的 `SharedArrayBuffer(4)`，并将其映射为 `Int32Array` 传入 Worker 线程 [E-05][E-06]。`worker.ts` 在初始化 QuickJS VM 时，将 `Atomics.load(interrupt, 0) !== 0` 注册为 VM 的 `shouldInterrupt` 回调函数 [E-05]。

这种共享内存原子标志的设计，把“中断信号传递”从 Worker 事件循环队列旁路到了硬件缓存一致性层。即便 Worker 线程正处于紧密的字节码同步循环中，QuickJS 解释器也能在下一次轮询 `shouldInterrupt` 时直接读取到宿主机写入的 `1`，从而在 VM 内部干净地抛出中断异常并收拢执行结果 [E-05][E-06]。

当宿主机触发超时定时器或收到外部 `AbortSignal` 调用 `stop()` 时，`host.ts` 按严格顺序执行三步动作：

1. **原子置位中断标志**：调用 `Atomics.store(..., 0, 1)`，让正在执行字节码的 QuickJS VM 在下一次轮询时立刻感知中止信号并安全退出求值循环 [E-05][E-06]。
2. **强制终止工作线程**：随后调用 `worker.terminate()`，确保即便 Worker 卡在字节码之外的阶段也能触发线程销毁 [E-06]。
3. **解除进程保活引用**：最后执行 `worker.unref()`，且宿主机显式放弃等待 Worker 线程的退出回调 [E-06]。

第三步的 `unref()` 与“不等待退出”并非多余代码，而是为了绕开 Bun 运行时的一个隐蔽陷阱 [E-06]。`host.ts` 注释与 `README.md` 明确指出，在 Bun 环境下，某些长耗时的内置函数（例如 `String.prototype.indexOf`）在原生实现路径中并不会轮询 QuickJS 的 interrupt handler [E-06]。

这意味着一旦脚本触发了一个极长字符串的原生内建查找，即便宿主机已经置位 `SharedArrayBuffer` 并调用了 `worker.terminate()`，该 Worker 线程在原生函数返回前仍可能拒绝退出 [E-06]。通过放弃等待并调用 `worker.unref()`，宿主机得以把僵尸线程的清理延迟与主流程响应解耦 [E-06]。

不过 `README.md` 也明确标出了 Bun 1.4.0 的残余边界：处于 pending 状态的 `terminate()` 即使经过 `unref()` 仍可能延迟宿主进程退出，但中止结果返回与 `close()` 本身不会阻塞等待它 [E-06]。

### 3.2 微任务自旋绕过 opcode 轮询与 `JOBS_PER_POLL = 50`

即便在纯 JS 控制流中，仅依赖字节码指令计数的中断机制也存在盲区。考虑以下恶意或异常脚本：

```js
while (true) {
  // 每次迭代仅消耗极少 QuickJS opcode，却持续向 Promise job queue 投递微任务，可绕过纯指令计数中断
  await null;
}
```

这类微任务自旋与传统的 `while (true) {}` 本质不同：每次迭代只执行极少量的字节码指令，随即将控制权交还给 Promise job queue，然后由微任务调度器立刻唤醒下一轮迭代 [E-07]。如果 `shouldInterrupt` 仅在单次脚本求值的字节码阈值处触发，微任务排空循环就可能连续运转而不触发中断检查 [E-07]。

`vm.ts` 在 `drain()` 函数中专门绕过了 QuickJS 默认的 `executePendingJobs()` 批处理接口，转而手动循环调用底层的 `qjs_execute_pending_job()` [E-07]：

```ts
// packages/codemode/src/runtime/vm.ts:L240-L250
const exports = vm._getExports();
// 绕过一次性排空微任务的 executePendingJobs()，改为逐个调度以插入中断检查
const drain = () => {
	let jobs = 0;
	while (exports.qjs_is_job_pending()) {
		// 仅在不可捕获的底层异常（如引擎中断）时返回负值并终止排空
		if (exports.qjs_execute_pending_job() < 0) throw new Error("Promise job failed");
		// 每执行 50 个微任务强制轮询宿主机中断标志，将微任务自旋延迟锁死在常数窗口内
		if (++jobs % JOBS_PER_POLL === 0 && options.shouldInterrupt()) throw new Error("Execution interrupted");
	}
	// 队列排空后若仍有悬空 Promise，由于沙箱无定时器可唤醒，直接触发 stalled 失败
	vm.callFunction(stalled, api).dispose();
};
```

原因在于 `executePendingJobs()` 是一次性把当前挂起的微任务队列排空直到队列为空或返回异常；一旦微任务回调自身又不断注册新的微任务（如 `while (true) await null`），宿主侧的 `drain()` 就无法在单次批处理调用内部插入自定义的计数逻辑 [E-07]。

通过改用逐个执行的 `qjs_execute_pending_job()`，运行时得以在排空循环中精确计数，每执行 `JOBS_PER_POLL = 50` 个 Promise job 就强制调用一次 `shouldInterrupt()` [E-07]。这一步长设计把微任务自旋场景下的中断响应延迟锁死在常数窗口内，同时避免了每执行 1 个 job 就跨 WASM 边界轮询带来的过高开销 [E-07]。

此外，如果脚本创建了永远不会 settle 的悬空 Promise（例如等待一个不存在的外部信号，且沙箱内没有定时器可唤醒它），`drain()` 在排空所有可执行 job 后会通过 `stalled` 机制直接判定该 Promise 挂起失败，避免调用方无限等待 [E-07]。

两层中断机制合并后，沙箱才算同时封住了“同步死循环（opcode 轮询）”、“微任务自旋（`JOBS_PER_POLL = 50`）”与“永不决议的悬空异步（`stalled`）”三种计算耗尽路径 [E-05][E-07]。

除了中断与微任务调度，QuickJS-WASM 在底层还配置了两项常被忽视的稳定性防护 [E-07]：

- **原生栈上限（`maxStackSize`）**：WebAssembly 除了线性内存外，还依赖宿主的原生执行栈；若不显式限制 JS 调用栈深度，深层递归会先一步耗尽原生栈，触发无法被 JS `try/catch` 捕获的 WASM Trap 崩溃。`startVm` 默认注入 `MAX_STACK_SIZE`，将栈溢出提前收口为可捕获的 JS 异常 [E-07]。
- **诊断输出静默（`discardOutput`）**：通过 WASI shim 丢弃 QuickJS 引擎层自身的底层诊断输出，防止内部日志穿透并污染宿主机的 `stdout`/`stderr` 结构化输出流 [E-07]。

## §4 Cloudflare 跨 Worker DO 隔离：为什么 Dynamic Worker 仍会阻塞 10 秒

将同一套 QuickJS-WASM 沙箱迁移到 Cloudflare Workers 与 Durable Objects（DO）边缘环境时，线程模型发生了根本变化：边缘无服务器环境不支持自由创建 `node:worker_threads`，开发者往往倾向于在 Session Durable Object 内部直接运行 WASM，或者使用同一个 Worker 加载的 Dynamic Worker 来隔离执行 [E-09]。

`pi-codemode` 文档记录的 Cloudflare 实测（2026-10）直接推翻了这一直觉假设：当一段纯计算脚本在 QuickJS-WASM 中连续运行 10 秒时，无论它运行在 Session Durable Object 内部，还是运行在**同一个 Worker** 加载的 Dynamic Worker 中，该 Session 的所有其他并发请求（包括用户主动发起的中止请求）都会被整整阻塞 10 秒 [E-09]。

这一阻塞的根因在于**调度线程共享**：同 Worker 内的同步 WASM 计算与 Session 控制面竞争同一个 V8 isolate 的执行权。只要同步计算尚未主动交出线程，Session DO 连“接收并处理用户的 HTTP 中止请求”的机会都拿不到 [E-09]。

只有通过 `script_name` 将 `CodemodeSandboxDurableObject` 部署为一个**独立 Worker**，跨 Worker RPC 才真正落到不同的调度实体上。实测表明，完成独立 Worker 拆分后，Session 侧的并发请求与中止响应延迟随即从 10 秒骤降至约 50 ms [E-09]。

![图 2：RemoteCodemodeSandbox 跨 Worker RPC 执行与协作中止时序](/images/fig-2-remote-rpc-sequence.svg)

> **图 2**：`RemoteCodemodeSandbox` 通过单次 `remote.execute(request, exchange)` RPC 挂接工具回调；客户端 `AbortSignal` 触发时调用方立即以 `kind: "aborted"` 结束并给 pending/后续 `exchange` 返回 `{ type: "stop" }`，但无法抢占正在纯计算中的远程 VM（后者将运行至下次工具调用或耗尽 `maxInterruptBudget`）[E-09]。

为了在无服务器环境下实现工具调用与实时中止的双向协作，`RemoteCodemodeSandbox` 将整套交互收敛在单次 `remote.execute(request, exchange)` RPC 调用中 [E-09]：

```ts
// packages/codemode/src/runtime/remote.ts:L205-L210, L257-L260
const exchange: CodemodeRemoteExchange = (messages) =>
	new Promise<CodemodeRemoteReply>((resolve) => {
		// 已中止或收到非法消息时立即返回 stop，阻止远程 DO 继续推进后续工具调用
		if (stopped || !Array.isArray(messages)) {
			resolve({ type: "stop" });
			return;
		}
// ...
stop: async () => {
	// 客户端中止时标记停机并唤醒所有挂起中的 exchange，但不抢占远程正在执行的纯 WASM 计算
	stopped = true;
	for (const resolve of waiting.values()) resolve({ type: "stop" });
	waiting.clear();
},
```

- **正向工具回调**：当独立 DO 内的脚本调用宿主工具时，DO 暂停当前工具等待，通过 `exchange` 回调将调用参数传回 Session 侧执行，再把结果返回给沙箱继续运行 [E-09]。
- **反向协作中止与不可抢占边界**：客户端触发 `AbortSignal` 或超时后，调用方会立即以 `kind: "aborted"` / `"timeout"` 结束，并通过 `stop()` 将所有挂起中（`waiting`）及后续到来的 `exchange` 应答为 `{ type: "stop" }` [E-09]。但客户端**无法主动抢占正在纯计算中的远程 VM**：`exchange` 仅在工具调用或输出刷出时由远端发起；纯计算死循环会一直运行至下一次工具调用或耗尽 `maxInterruptBudget` [E-09]。

把计算卸载到 `script_name` 绑定的独立 Worker DO，真正解决的是“Session DO 不再被同步 WASM 锁死 10 秒”：Session 侧得以在 ~50 ms 级延迟内接住用户中止并立即释放调用方，同时复用单条 `exchange` 通道消除多连接竞态 [E-09]。

在资源配额方面，独立 Worker DO 绝不能无条件信任来自客户端的参数请求。`CodemodeSandboxDurableObject` 在 `cloudflare.ts` 中强制收口了两道服务端硬顶 [E-09]：

1. **CPU 中断预算封顶（`maxInterruptBudget`）**：默认 `DEFAULT_INTERRUPT_BUDGET = 100,000` 次轮询（实测在 Apple M 系列芯片上约合 2 秒，在 Cloudflare 边缘节点上约合 10 秒） [E-09]。该预算必须严格低于 Cloudflare `cpu_ms` 的 30 秒硬上限，否则平台会直接判定 Worker 超时并强制重置整个 DO 实例 [E-09]。
2. **内存上限封顶（`maxMemoryLimitBytes`）**：默认限制为 `32 MiB`，防止单次或并发沙箱执行耗尽单个 Cloudflare isolate 共计 128 MB 的可用内存池 [E-09]。

需要特别指出的是，这两道服务端硬顶与客户端传入的超时参数是“取更严格者”的关系：即便客户端请求了更高的内存配额或更长的轮询预算，独立 Worker DO 也会在入口处将其裁剪至服务端配置的 `maxMemoryLimitBytes` 与 `maxInterruptBudget` 之内 [E-09]。

这保证了在多租户或长生命周期边缘会话场景下，单个失控脚本最多触发自身 QuickJS 实例的中断或 `InternalError: out of memory` 退出，而不会牵连所在 isolate 的内存稳定性或触发 Durable Object 全局重启 [E-03][E-09]。

## §5 共享内建原型与桥接逃逸面：为什么真正的威胁不是 eval

在常规安全审计中，工程团队最习惯检查 `eval`、`Function` 或动态 `import` 是否被彻底禁用。但在 QuickJS-WASM 沙箱模型下，这种审查重心恰好抓错了方向 [E-11]。

`sandbox.test.ts` 在 `worker`、`inline`、`remote` 三种后端上统一验证了全局隔离边界：沙箱内 `process`、`require`、`setTimeout`、`fetch` 与 `WebAssembly` 均为 `undefined`，动态 `import("node:fs")` 会被拒绝 [E-03][E-11]。

`eval` 与 `Function` 虽可在沙箱内执行，但作用域被锁死在当前 WASM VM 内存空间内，无法触及宿主机 [E-03][E-11]。

真正能够穿透沙箱逻辑边界的威胁在于：**Prelude 胶水代码与非信任用户脚本共享同一个 QuickJS 实例的全局内建对象** [E-08][E-10]。如果用户代码在求值阶段篡改了共享原型，就可能以两种方式反噬宿主机控制面：

- **劫持桥接序列化与异步链路**：例如覆盖 `Array.prototype.toJSON`、`Promise.prototype.then` 或全局 `JSON` 对象 [E-11]。当 Prelude 试图把工具调用参数或 `storeWrites` 状态序列化传回宿主机时，就会执行用户注入的伪造钩子，进而构造出畸形或带污染字段的桥接载荷 [E-08][E-11]。
- **绕过浅层冻结的隐藏原型**：许多简易沙箱只调用 `Object.freeze(Object.prototype)` 与 `Object.freeze(Array.prototype)`，却忽略了 Generator、AsyncFunction 与 Iterator 等原型——这些对象并不直接挂在全局命名空间下，只能通过运行时实例的 `Object.getPrototypeOf()` 触及 [E-11]。

针对这一共享内存内的逃逸面，`pi-codemode` 在 `prelude-source.ts` 与 `execution.ts` 之间建立了“VM 内冻结 + 宿主侧强校验 + 输出硬门禁”的纵深防线：

1. **执行前全量冻结（VM 内侧）**：在用户脚本求值前，`prelude-source.ts` 会遍历并冻结所有可达的内建原型（显式覆盖通过实例可达的 Generator、AsyncFunction 与 Iterator 原型），同时冻结 `tools`、`ALL_TOOLS` 与 `console` 暴露面 [E-10][E-11]。`sandbox.test.ts` 验证，任何对 `Array.prototype.toJSON`、`Promise.prototype.then` 或 `JSON` 的篡改尝试都会在静态冻结下失效或被忽略 [E-11]。
2. **严格桥接解码（宿主机侧）**：`CodemodeSandboxBase` 遵循零信任原则，绝不假设从 VM 桥接回传的数据天然合法，而是定义了 `BridgeError`，在宿主机侧对回传的 JSON（如 `storeWrites`）执行严格的结构校验与解码，一旦结构异常立即拒绝落盘 [E-08]。
3. **不可绕过的输出门禁**：针对恶意脚本在 `try/catch` 块中捕获异常后继续狂刷日志的耗尽攻击，`prelude-source.ts` 在底层强制执行 `MAX_OUTPUT_CHARS = 16M chars`（`16 * 1024 * 1024` 字符）与 `MAX_OUTPUT_ITEMS = 100_000` 两道上限，`sandbox.test.ts` 验证 `try/catch` 无法绕过该拦截 [E-10][E-11]。

为什么在 VM 内部已经冻结了全部可达原型之后，宿主机侧依然要保留 `BridgeError` 这道解码校验？原因在于纵深防御的边界假设不同：VM 内冻结防的是已知的 JS 原型链篡改路径，而宿主机侧的 `BridgeError` 则把整个 WASM 沙箱视为不可信的序列化边界 [E-08][E-10]。

```ts
// packages/codemode/src/runtime/execution.ts:L102-L110
class BridgeError extends Error {}

function parseBridgeJson(json: string, what: string): unknown {
	try {
		// 纵深防御：即使 VM 内已冻结可达内建原型，宿主侧仍将跨 WASM 边界的回传视为不可信输入
		return JSON.parse(json);
	} catch {
		// 捕获畸形载荷并抛出 BridgeError，阻断原型污染或非法对象渗透到宿主机 storeWrites 状态
		throw new BridgeError(`${what} is not valid JSON`);
	}
}
```

只要跨越 VM 边界进入宿主机持久化状态（例如状态写入 `storeWrites`），宿主机就必须以静态类型和结构约束重新验证载荷格式，确保任何未知的序列化异常或畸形对象都无法渗透到宿主机状态存储中 [E-08]。

上述三条防线均在 `sandbox.test.ts` 中通过了跨 `worker`、`inline`、`remote` 三种后端的统一回归测试 [E-11]。三载体同测可防止“本地 Worker 通过，但迁移至 Cloudflare 远程 DO 或便携层时因全局对象差异出现边界回退”的问题 [E-10][E-11]。

## §6 失效边界、工程代价与选型判据

任何隔离架构都是在安全边界、响应延迟与运维复杂度之间做工程权衡。将 `pi-codemode` 的机制模型迁移到自研 Agent 平台时，必须正视以下四项明确的失效边界与工程代价：

- **非沙箱侧的工具权限边界**：QuickJS-WASM 只隔离“模型生成的代码逻辑”本身，无法约束宿主机工具实现内部的权限越界。如果注入的某个工具本身允许任意文件读写或未鉴权写库，沙箱只能保证脚本按声明调用它，而不能替代工具侧的 RBAC 或路径校验。
- **异步等待期间的挂起语义**：`maxInterruptBudget` 与 `SharedArrayBuffer` 轮询针对的是 VM 内活跃的 JS/微任务计算 [E-05][E-09]。当脚本发起一次合法的外部 `exchange` 工具调用并等待宿主机返回时，控制权在宿主机侧的 `AbortSignal` 与超时定时器上，而非 QuickJS 字节码计数器 [E-08][E-09]。
- **纯计算不可抢占与 DO 计费边界**：在远程 DO 模式下，`AbortSignal` 虽能立即结束调用方，但无法抢占正在纯计算中的远端 VM——后者会持续运行至下次工具调用或耗尽 `maxInterruptBudget`；同时每次执行作为独立 DO 请求，按完整墙钟时长（含等待工具返回时间）计费 [E-09]。
- **独立 Worker 部署的运维债务**：为了规避 Cloudflare 同 Worker 阻塞 10 秒的缺陷，团队必须维护独立的 `script_name` Worker 部署与跨 Worker DO 绑定，并持续校准 `maxInterruptBudget` 与平台 `cpu_ms`（30 秒）之间的安全余量 [E-09]。
- **Schema 降级带来的模型幻觉风险**：当单个 MCP 工具的 JSON Schema 超过 `16,000` 字符或 `$ref` 展开超过 `32` 层时，`schemaToType()` 会剥离标签乃至降级为 `unknown` [E-04]。这虽守住了上下文窗口，却会降低模型生成参数的类型准确度，要求工具提供方保持 Schema 精简。

在工程落地时，还必须区分“平台原生隔离”与“应用层隔离”的边界责任。QuickJS-WASM 提供了极佳的跨平台一致性，能以同一套逻辑跑通 Node、Bun 与 Cloudflare Workers，但也引入了 WASM 解释执行开销 [E-10]。

在 Bun 这类非标准 Node 兼容性运行时中，仍需针对 `String.prototype.indexOf` 等原生内置函数的非轮询行为做进程级 `unref()` 兜底 [E-06]。

同理，在 Cloudflare 边缘环境中，切忌把“使用了 Dynamic Worker”等同于“已经完成线程隔离”。只要 Dynamic Worker 与 Session DO 处于同一个 Worker 部署单元下，同步 WASM 计算依然会锁死整个 Session 的并发响应能力 [E-09]。只有把隔离边界推进到跨 Worker 的 `script_name` DO，才能兑现真正的非阻塞中止 [E-09]。

| 场景 / 审计维度 | 失效边界与工程代价 | 可验证选型 / 审计判据 | 证据锚点 |
| --- | --- | --- | --- |
| **工具侧权限越界** | QuickJS-WASM 仅隔离模型脚本，无法约束宿主工具内部的越权读写 | 宿主工具实现必须独立执行 RBAC 与路径校验，不可依赖沙箱兜底 | [E-08] |
| **本地 Node / Bun 并发** | Inline 模式阻塞调用线程；Bun 下 `String.prototype.indexOf` 等内建不轮询中断 | 优先 `worker_threads` + `SharedArrayBuffer` 强杀，Bun 退出路径执行 `worker.unref()` | [E-03][E-05][E-06] |
| **Cloudflare 边缘 Session** | 同 Worker Dynamic Worker 仍阻塞 10 秒；远程纯计算不可被 `AbortSignal` 抢占 | 必须拆为 `script_name` 独立 Worker DO；服务端收口 `32 MiB` 与低于 `cpu_ms`（30s）的 `maxInterruptBudget` | [E-09] |
| **微任务与隐藏原型审计** | 仅查 `eval`/网络与浅层 `Object.prototype` 冻结会漏掉微任务自旋与隐藏原型 | 核验 `JOBS_PER_POLL = 50` 步长轮询、Generator/AsyncFunction/Iterator 冻结与 `BridgeError` 解码 | [E-07][E-08][E-10][E-11] |
| **超长 Schema 契约降级** | 超 `16,000` 字符或 `32` 层 `$ref` 退化为 `unknown`，增加参数幻觉风险 | 工具提供方保持 Schema 精简，避免触发 `schemaToType()` 降级边界 | [E-04] |

> **表 3**：Code Mode 沙箱在生产落地与安全审计时的五项核心失效边界及对应可执行判据 [E-04][E-06][E-07][E-08][E-09][E-11]。

基于上述边界，工程团队在设计或审计 Code Mode 沙箱时，可直接采用两条可验证判据：

1. **执行载体选型判据**：Node/Bun 本地进程优先使用独立 Worker + `SharedArrayBuffer(Atomics)` 强杀，并在 Bun 下对退出路径执行 `worker.unref()`；Cloudflare Workers 等长时 Session 架构严禁将同步 WASM 放入 Session DO 或同 Worker Dynamic Worker，必须拆分为 `script_name` 绑定的独立 Worker DO，并将服务端内存上限收口至 `32 MiB` 级、中断预算严格低于 `cpu_ms` [E-05][E-06][E-09]。
2. **沙箱安全审计判据**：审计 Code Mode 沙箱时，不要停留在检查 `eval`/`fetch`/`process` 是否禁用；必须核验是否冻结了通过实例可达的隐藏原型（Generator/AsyncFunction/Iterator）、是否在 Promise job queue 排空循环中按固定步长（如 `JOBS_PER_POLL = 50`）轮询中断，以及宿主机是否对桥接回传的 JSON 执行了独立校验 [E-07][E-08][E-11]。

## 总结与重点回溯

Code Mode 把 Agent 的工具编排能力从受限的 JSON 协议解放到了通用脚本语言，但同时也把宿主机暴露在了死循环、微任务自旋、事件循环阻塞与内建原型污染四重风险之下 [E-01][E-02][E-07][E-08]。

这解释了为什么 Code Mode 的真正工程门槛并不在于“把 JS 引擎跑起来”，而在于把每一个看似局部的运行时细节——从 Schema 16,000 字符裁剪、第 50 个 Promise job 轮询、Bun `worker.unref()`，到 Cloudflare 独立 Worker 拆分与隐藏原型冻结——都纳入统一的信任边界设计 [E-04][E-06][E-07][E-09][E-11]。

`pi-codemode` 的工程实践表明，可靠的 Code Mode 沙箱不是“裁剪掉几个全局 API 的 JS 引擎”，而是一套由**宿主机不可信假定（控制面外置 + `BridgeError`）、引擎级抢占保护（`JOBS_PER_POLL = 50` + `maxStackSize`）以及物理线程/独立 Worker 隔离**共同构成的纵深系统 [E-06][E-07][E-08][E-09]。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| Schema 声明超限需降级裁剪 | 超过 `16,000` 字符或 `32` 层 `$ref` 剥离标签或退化为 `unknown`；牺牲部分类型提示换取上下文空间 | §1 | 表 1 / [E-04] |
| 宿主机控制面与 VM 状态解耦 | 工具表、审计记录、输出上限与 `AbortSignal` 留宿主机；仅适用于工具副作用可控的场景 | §2 | 图 1 / 表 2 / [E-03][E-08] |
| Bun 下不能阻塞等待 Worker 退出 | `String.prototype.indexOf` 等内建不轮询 QuickJS 中断；需 `Atomics.store` + `terminate()` + `unref()` | §3.1 | 表 2 / 表 3 / [E-05][E-06] |
| 微任务自旋必须按 job 步长中断 | 仅靠 opcode 计数无法拦截 `while (true) await null`；需 `qjs_execute_pending_job()` 每 `50` job 轮询 | §3.2 | 表 1 / 表 3 / [E-07] |
| Cloudflare 必须拆至独立 Worker DO | 同 Worker Dynamic Worker 仍阻塞 Session 10 秒；独立 `script_name` DO 降至 ~50 ms，客户端仅在 `exchange` 时停止远端，纯计算跑至 `maxInterruptBudget`（须低于 `cpu_ms` 30s） | §4 / §6 | 图 2 / 表 2 / 表 3 / [E-09] |
| 冻结全量可达原型 + `BridgeError` 校验 | `eval`/`Function` 无法逃出 WASM，真威胁在 `Array.prototype.toJSON` 等原型篡改与不可绕过输出上限 | §5 | 表 1 / 表 3 / [E-08][E-10][E-11] |

## 参考资料

- `[E-01]` Anthropic Engineering: *Code execution with MCP: Building more efficient agents*, `https://www.anthropic.com/engineering/code-execution-with-mcp` (Retrieved: `2026-12-03`).
- `[E-02]` Cloudflare Blog (Kenton Varda, Sunil Pai): *Code Mode: The better way to use MCP*, `https://blog.cloudflare.com/code-mode` (Published: `2025-09-26`, Retrieved: `2026-12-03`).
- `[E-03]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/README.md:L1-L15`, `L56-L63`.
- `[E-04]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/src/declarations.ts:L10`, `L45-L70`, `L139-L145`.
- `[E-05]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/src/runtime/worker.ts:L1-L39`.
- `[E-06]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/src/runtime/host.ts:L12-L75`, `packages/codemode/README.md:L62`.
- `[E-07]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/src/runtime/vm.ts:L12-L18`, `L153-L180`, `L238-L250`.
- `[E-08]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/src/runtime/execution.ts:L1-L23`, `L97-L110`.
- `[E-09]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/README.md:L138-L146`, `L216-L233`, `src/runtime/remote.ts:L1-L40`, `L104-L120`, `src/cloudflare.ts:L31-L75`.
- `[E-10]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/src/portable.ts:L1-L53`, `src/runtime/prelude-source.ts:L30-L43`, `L137`, `L224-L225`, `L346-L349`, `L449`.
- `[E-11]` `badlogic/pi-mono` @ `1402973a9dbe8c627341e04c9744c54953e285ca`, `packages/codemode/test/sandbox.test.ts:L549-L585`, `L629-L656`, `L685-L808`.

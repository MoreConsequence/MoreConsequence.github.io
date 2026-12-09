---
title: "Promise 三态机与 async/await 执行时序"
description: "Promise/async/await 让人昏头，是因为我们按'异步'理解它们，而它们本质是状态机加排队：Promise 的构造函数同步执行、回调异步排队；async 函数体同步跑到第一个 await；await 与 .then 都在微任务检查点恢复，但不能从日志顺序臆测内部 Job 数；未处理的 reject 在当前 Node v24 进程中以非零状态退出。仓库内 smoke 记录了这些可复验边界。"
publishedAt: "2026-08-10"
updatedAt: '2026-12-07'
tags: ["JavaScript", "前端", "并发"]
draft: false
featured: false
series: "浏览器原理"
---

**TL;DR：** Promise、async、await 让人昏头，是因为把「异步」理解成了「延迟执行」；它们真正做的是「同步执行 + 微任务排队」。三条可复验边界：Promise 构造与回调注册同步，`.then` 回调异步入队；async 函数体同步跑到第一个 await；await 恢复与 `.then` 都在微任务检查点发生。内部 Job 数不能从打印顺序外推，未处理 reject 在 Node v24 本地 smoke 中以非零状态退出。

## 前言

一段 `console.log` 顺序就能让最有经验的工程师算错。原因通常不是语法不熟，而是心智模型把「注册回调」与「执行回调」混成了同一个时刻。

本文只讨论可观察语义：哪些代码在当前同步段执行，哪些在微任务检查点恢复，哪些错误会改变进程状态。运行时内部的 Job 数量与优化路径不在可观察契约内。

> **核心命题卡**
> - **核心问题**：Promise 的状态转换、async 函数体的同步边界、await 的恢复时机，以及未处理 rejection 的进程语义分别是什么？
> - **核心判断**：Promise 是「同步构造 + 状态机 + 微任务排队」；async 函数体同步执行到第一个 await；await 与 `.then` 都在微任务检查点恢复，但日志顺序不能证明内部 Job 数。
> - **适用边界**：以 ECMAScript 规范与当前 Node v24 本地 smoke 为证据；浏览器与其他 runtime 的错误上报行为需单独验证。
> - **跳读索引**：直觉纠偏 → §1；三态机 → §2；async/await 展开 → §3；错误时序 → §4；组合子 → §5；thenable → §6；判据回溯 → 总结。

---

## §1 Promise 不是「延迟执行」，而是「同步执行 + 微任务排队」

先看一段最小谜题：同步日志、setTimeout、queueMicrotask 与 then 混在一起，输出顺序直接暴露谁在同步段、谁在排队。

![JavaScript 事件循环 (Event Loop)、Promise 微任务队列 (Microtask) 与执行时序模型](../../../public/images/js-event-loop-microtask-promise-timing.svg)

> **图 1**：Promise 的构造与注册留在同步段，回调在微任务检查点按 FIFO 恢复；宏任务必须等当前微任务队列清空后才开始。

```js
// 不变量：同步段先跑完 A/E；微任务按注册顺序 C→D；宏任务 B 最后
console.log("A");
setTimeout(() => console.log("B"));
queueMicrotask(() => console.log("C"));
Promise.resolve().then(() => console.log("D"));
console.log("E");
// 实测输出：A E C D B
```

输出顺序给出四条可观察事实：

1. **构造与注册是同步的**：`Promise.resolve().then(...)` 这一行在打印 E 之前就把回调注册好了；
2. **回调执行被推迟到同步代码全部跑完**（A、E 先出）；
3. **回调进的是微任务队列**：C（`queueMicrotask`）先注册所以先出，D 后注册后出——微任务按 FIFO 排队，不是按「谁更高级」；
4. **宏任务（setTimeout）永远在微任务清空之后**。

真正的模型是状态机加订阅器：Promise 只有 pending、fulfilled、rejected 三态，且只能定型一次；then 在定型时把回调投进微任务队列。同步部分与异步部分被检查点隔开。

## §2 状态机三态一次定型，回调只在定型时入队

Promise 的语义可以压缩成一张状态表；关键不是状态名，而是「何时入队」。

| 状态 | 触发方式 | 之后的行为 |
|---|---|---|
| `pending` | 构造时 | 等待 `resolve` / `reject` |
| `fulfilled` | 调 `resolve(value)` | 该 promise 上注册的 `.then` 回调排入微任务 |
| `rejected` | 调 `reject(reason)` 或执行体 throw | 该 promise 上注册的 `.catch`/第二个参数排入微任务 |

> **表 1**：pending 期间回调被挂起，fulfilled/rejected 定型的那一刻才把对应回调排入微任务；状态不可逆。

三条语义都可由行为验证：

1. **状态只能变一次**：`resolve` 之后再调 `reject` 无效（后来的调用被忽略）。
2. **回调注册时机 vs 执行时机分离**：`p.then(fn)` 在 promise 已定型时，`fn` 不会同步运行，而是立即排入微任务；在未定型时，`fn` 被挂起，等定型的那一刻入队。
3. **then 返回新 promise**：`.then` 链是「新状态机接旧状态机」，所以 `p.then(f).then(g)` 里 g 一定在 f 之后，且 f 的返回值会传给 g。

谜题 3 只能证明「await 恢复与 `.then` 回调都在微任务检查点」这一相对顺序；它不能单独证明 V8 内部排了几个 Promise Job。「await 少烧一个微任务」需要版本绑定的运行时证据。

```js
// 不变量：await 恢复与 then 回调都排在两个先入队微任务之后，证明 FIFO 与检查点位置
let n = 0;
queueMicrotask(() => n++);
queueMicrotask(() => n++);

async function f() {
  await Promise.resolve();
  console.log("await 恢复时 n =", n, "（排在", n, "个先入队微任务之后）");
}
f();

let m = 0;
queueMicrotask(() => m++);
queueMicrotask(() => m++);
Promise.resolve().then(() => console.log("then 回调时 m =", m));
// 实测输出：
// await 恢复时 n = 2
// then 回调时 m = 2
```

两个恢复都排在 2 个先入队微任务之后，说明 FIFO 与恢复位置；这不等于内部只排一个 Job，也不等于所有 Node/V8 版本成本相同。fast path、thenable 交接与版本实现都会改变内部路径。

## §3 async 函数体同步跑到第一个 await，之后才排微任务

谜题 2 把「async 是语法糖」这句话拆开：函数体并不是整体延后，而是同步执行到第一个 await。

```js
// 不变量：调用 f() 先同步打印 f:start，遇到 await 才挂起并返回 promise
async function f() {
  console.log("f:start");
  await Promise.resolve("p");
  console.log("f:after-await");
}
console.log("main:before-f");
f();
console.log("main:after-f");
Promise.resolve("q").then((v) => console.log("main-then:", v));
// 实测输出：
// main:before-f
// f:start        ← async 函数体是同步执行的！
// main:after-f
// f:after-await  ← await 之后的代码排进微任务
// main-then: q
```

可观察行为是「同步跑到第一个 await，然后返回一个 promise」：

1. 调用 `f()` 时，函数体从第一行**同步**执行到 `await` 表达式；
2. `await` 把函数挂起，`f()` 立即返回一个 pending 的 promise；
3. await 后的代码（含后续所有 await）被压缩进微任务队列，逐个排队恢复；
4. 整个 async 函数无论中间有几个 await，**对外只返回一个 promise**，它的 settled 状态由函数体最终结果决定。

另一个常见误解是「await 一个同步值会原地继续」。谜题 4 显示：`await 42` 同样让出当前同步段。

```js
// 不变量：await 非 promise 值也让出同步段，after-await 排在 sync-end 之后
const order = [];
async function f() {
  order.push("before-await");
  await 42;                 // 非 promise
  order.push("after-await");
}
f();
order.push("sync-end");
queueMicrotask(() => order.push("microtask"));
setTimeout(() => console.log("最终顺序:", order.join(" -> ")), 0);
// 实测输出：
// 最终顺序: before-await -> sync-end -> after-await -> microtask
```

`after-await` 排在 `sync-end` 之后，说明 `await 42` 不会原地续跑；它又排在 `microtask` 之前，是因为本次运行中 await 的恢复回调先入队，FIFO 决定了观察顺序。

## §4 async 里的 throw 就是 reject，没接 catch 就是程序错误

async 函数体里的 throw 不会同步抛给调用方，而是把返回的 promise 置为 rejected；错误随后沿 then/catch 链传播。

```js
// 不变量：async 内 throw 等价于返回 rejected promise，catch 返回值可恢复链条
async function boom() {
  throw new Error("同步 throw");
}
boom()
  .catch((e) => { console.log("catch 到:", e.message); return "救回"; })
  .then((v) => console.log("catch 之后恢复:", v));
// 实测输出：
// catch 到: 同步 throw
// catch 之后恢复: 救回
```

错误时序的三条规则：

1. **async 函数体 throw → 返回的 promise 变为 rejected**（谜题 6 实测：`.then(成功回调, 失败回调)` 里走的是失败回调）；
2. **`.catch` 返回什么，链条就是什么**：返回普通值 → 下一个 `.then` 恢复；返回 rejected promise → 错误继续往下传；
3. **没接 `.catch` 的 rejected promise 是程序错误**：Node v24 本地 smoke 直接以 exit 1 退出，连宏任务都来不及跑。浏览器通常打印 Uncaught (in promise) 而不崩溃——但「不崩」不等于「没事」。

![Promise 异常传播时序：async throw、catch 链恢复与未处理 Reject 崩溃](../../../public/images/promise-microtask-queue-execution-order.svg)

> **图 2**：async throw 把异常转换为 rejected 状态；`.catch` 的返回值决定链条是否恢复，未处理 rejection 在当前 Node 进程中直接终止。

## §5 组合子的差异在「等谁」：all 的 fail-fast 与串行/并行的关键路径

四个组合子不是同义替换，它们对「失败」和「完成」的定义不同。

| 组合子 | 语义 | 固定输入下的可观察行为（a=50ms、b=20ms 失败、c=100ms） |
|---|---|---|
| `Promise.all` | 全部成功才算成功，**任一失败立即整体失败** | b 失败时整体 reject，但 c 仍继续执行 |
| `Promise.allSettled` | 等所有任务落定，不管成败 | 所有任务落定后返回 `['fulfilled','rejected','fulfilled']` |
| `Promise.race` | 第一个落定的结果为准 | 最快那个的 status 为准 |
| `Promise.any` | 第一个**成功**的为准；全失败才 reject | 最慢成功者决定耗时 |

> **表 2**：all 在首个失败时立即 reject 但其余任务继续运行；allSettled 等全部落定；race 取首个落定；any 取首个成功。

`all` 的 fail-fast 常被误读为「取消其余任务」：它只提前结算聚合结果，c 的任务仍在后台继续。需要等全部落定时，用 `allSettled`。

串行与并行的差别在关键路径。假设 3 个任务各耗时 80ms，且互不依赖：

```text
# 不变量：固定 3 个 80ms 任务时，串行关键路径 240ms、并行 80ms；不是 wall-clock benchmark
串行（await 一个接一个）: 关键路径 240ms  ← 80+80+80
并行（Promise.all）      : 关键路径  80ms  ← max(80,80,80)
```

决策点：两个任务没有依赖时，不要串行 await。`a()` 被调用时任务已经启动，串行 await 只是把恢复排了队；在任务耗时可比的假设下，关键路径约为并行版本的两倍。

## §6 await thenable 是把恢复权交给对方

最后一个陷阱：await 一个 thenable（带 then 方法的对象）时，恢复时机由那个 then 决定，而不是由 await 自己决定。

```js
// 不变量：await thenable 会调用其 then 并交出 resolve，恢复时间由 then 决定
let n = 0;
queueMicrotask(() => n++);
async function f() {
  await {
    then(resolve) {
      console.log("thenable 的 then 被调用 @ n =", n);
      setTimeout(() => resolve(), 30);   // 固定 30ms 延迟，仅示意 thenable 可延后 resolve
    },
  };
  console.log("await thenable 恢复 @ n =", n);
}
f();
queueMicrotask(() => n++);
// 实测输出：
// thenable 的 then 被调用 @ n = 1   ← 在微任务里被调用
// await thenable 恢复 @ n = 2      ← 等它的 resolve 之后（30ms 后）
```

await 的协议是「调用对方的 then，把 resolve 交出去」。thenable 可以把 resolve 延后到定时器、I/O，或永不调用；因此「await 一定很快恢复」不是契约。这里验证的是交接顺序，不是网络 I/O 的取消语义。

## 总结与重点回溯

回到前言：Promise 的「异步」不是延迟执行，而是同步段结束后在微任务检查点恢复。状态机保证三态一次定型，async 把函数体切成 await 前后的两段，错误沿 promise 链传播。

可观察时序不等于运行时成本。日志能证明 FIFO、同步边界与恢复位置，不能证明内部 Job 数量或跨版本性能；未处理 rejection 的进程行为也要绑定 runtime 与版本记录。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| Promise 构造与回调注册同步 | 执行体在构造时立即运行 | throw 会同步影响构造调用方 | §1、§2 | 图 1、表 1 |
| then 回调在定型时进入微任务 | 状态只能定型一次 | 已定型时也不会同步执行 | §2 | 表 1 |
| async 函数体同步跑到第一个 await | 以 ECMAScript async 语义为准 | await 之后的代码全部延后 | §3 | 代码块 |
| await 同步值也让出当前同步段 | 与值是否为 promise 无关 | 恢复仍在微任务检查点 | §3 | 代码块 |
| 未处理 rejected promise 终止进程 | 当前 Node v24 本地 smoke；浏览器行为不同 | 不能把「不崩」当成已处理 | §4 | 图 2、evidence |
| all 的 fail-fast 不取消其余任务 | 只提前结算聚合结果 | 需要等待全部落定时改用 allSettled | §5 | 表 2 |
| 无依赖任务应并行启动 | 任务耗时可比的假设下成立 | 有依赖时并行不缩短关键路径 | §5 | 代码块 |
| thenable 决定 await 恢复时机 | then 主动调用 resolve 才恢复 | 永不 resolve 会永久挂起 | §6 | 代码块 |

仓库 smoke 的原始输出与环境记录在 `evidence/js-async-await-promise-timing/2026-08-17-local/`。改完之后，用[事件循环的时间线排查法](/writing/understanding-event-loops)复查一遍；不要把本地微任务顺序当成网络 I/O 或取消语义。

## 参考资料

1. V8 博客 "Faster async functions and promises"（await fast path 的原理）：https://v8.dev/blog/fast-async
2. ECMAScript 规范 §27.2（Promise 对象）与 §14.7.6（async 函数）: https://tc39.es/ecma262/
3. MDN：Using promises / async function：https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Using_promises
4. Node.js unhandledRejection 行为变更说明（v15 起默认崩溃）：https://nodejs.org/api/process.html#event-unhandledrejection

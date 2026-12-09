---
title: "structuredClone 的五大核心语义与所有权转移"
description: "JSON 序列化克隆存在类型丢失与循环引用崩溃的顽疾。本文系统拆解 HTML 标准 structuredClone 的深层内存隔离、函数拒绝、类原型退化、循环引用拓扑保留以及 Transferable 零拷贝转移机制。"
publishedAt: "2026-09-14"
updatedAt: '2026-12-08'
tags: ["JavaScript", "TypeScript", "Node.js", "structuredClone", "内存管理"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** `JSON.parse(JSON.stringify(obj))` 只承诺 JSON 能表达的类型：`Date` 静默退化为字符串，`Map` 与 `Set` 变成空对象，`undefined` 字段被删除，循环引用直接抛出 `TypeError`。

Web 平台与 Node.js 17+ 提供的 `structuredClone` 实现结构化克隆算法：深层内存完全隔离，函数值抛出 `DataCloneError`，类实例保留数据字段但丢失原型，`Date`、`Map`、`Set` 与循环引用按图拓扑还原。

第二个可选参数 `transfer` 还可零拷贝移交 `ArrayBuffer` 所有权，移交后原件字节长度归零。

## 前言

深拷贝的难点不在“复制字段”，而在复制后仍要维持类型、原型与对象图这三类不变量。JSON 往返只保住了其中最窄的一部分，`structuredClone` 则把边界推进到结构化数据，但把函数与原型留在了原地。

把 `structuredClone` 当成“更强的 JSON”是另一种误读：它不会替你重建类实例，也不接受闭包函数。本文用六类破损对照和五项运行时语义，说明每次复制究竟保住了哪些不变量。

> **核心命题卡**
> - **核心问题**：如何在不丢失类型与图拓扑的前提下，安全复制复杂的 JavaScript 对象？
> - **核心判断**：`structuredClone` 用结构化克隆算法取代 JSON 往返，代价是函数不可克隆、类原型不随数据迁移。
> - **适用边界**：纯数据与二进制载荷适用；依赖类方法或闭包状态的领域对象需要显式 `clone()`。
> - **关键证据**：HTML Living Standard 的结构化克隆算法定义；`experiments/node-clone-semantics/clone.mjs` 的断言 C1–C5（深层隔离、函数拒绝、原型退化、循环图、8 字节 `transfer` 后归零）。

## §1 JSON 往返只保住 JSON 可表达的类型与无环结构

在很长一段时间里，深拷贝一个复杂状态对象常被简写为序列化再反序列化：

```js
// 不变量：JSON 往返只保留 JSON 可表达的类型，且要求对象图无环
const clone = JSON.parse(JSON.stringify(original));
```

这种做法在处理纯标量数据时看似正常，但在企业级 TypeScript 项目中，它破坏了六大核心数据不变量：

| 数据类型或结构 | `JSON.parse(JSON.stringify())` 表现 | `structuredClone()` 原生表现 |
| --- | --- | --- |
| `Date` 对象 | 静默退化为 ISO-8601 字符串，原型丢失 | 保持为独立的 `Date` 实例，毫秒时间戳严格一致 |
| `Map` 与 `Set` | 静默退化为 `{}` 空普通对象，数据全丢 | 保持为原生的 `Map` / `Set`，迭代器与方法完整 |
| 循环引用对象 | 抛出 `TypeError: Converting circular structure` | 正确还原图的拓扑闭环，内存地址不发生死循环 |
| `BigInt` 数值 | 抛出 `TypeError: Do not know how to serialize` | 原生深拷贝大整数，精度零损失 |
| `undefined` 字段 | 键名直接被静默删除 | 严格保留键名与 `undefined` 值 |
| `ArrayBuffer` | 变成普通数组或丢失二进制特性 | 完整克隆内存，支持零拷贝 `transfer` |

> **表 1**：JSON 往返在六类富类型上丢失的不变量，与 `structuredClone` 的对应还原边界。

## §2 structuredClone 的边界由结构化克隆算法逐项划定

通过针对 V8 运行时的确定性测试，`structuredClone` 的底层行为收敛为五项明确的系统契约。

### 1. 深度内存隔离（Deep Memory Isolation）

克隆不仅发生在最外层对象，所有嵌套的内部对象和数组均分配全新的独立内存堆地址。
修改克隆体内部任意层级的数组或字典，原始对象均保持完全不变。

```js
// 不变量：克隆体任意层级的写入都不得回流到 source
const source = { user: { tags: ["dev", "lead"] } };
const cloned = structuredClone(source);

cloned.user.tags.push("admin");
console.log(source.user.tags.length); // 依然严格为 2
console.log(cloned.user.tags.length); // 为 3，证明深层解耦
```

### 2. 函数值的强防御性拒收（Rejection via DataCloneError）

结构化克隆算法本质上服务于跨进程、跨 Worker 或跨线程的序列化传输。
闭包函数通常捕获了当前执行栈的变量作用域，在物理内存上无法脱离宿主上下文安全传输。
因此，算法不对函数进行静默忽略，而是直接抛出 `DOMException: DataCloneError`。

```js
// 不变量：函数值不可结构化克隆，必须以 DataCloneError 显式失败
try {
	structuredClone({ id: 1, calculate: () => 42 });
} catch (err) {
	console.log(err.name); // 输出 "DataCloneError"，绝不静默吞掉方法
}
```

### 3. 类实例的原型退化（Prototype Severing）

这是重构中极易引发逻辑 Bug 的边界：
若克隆一个自定义类（Class）的实例，算法会递归拷贝其持有的所有公有数据字段，但**不会克隆其原型链（Prototype Chain）**。

```js
// 不变量：克隆只复制自有数据字段，原型链与方法不随数据迁移
class Account {
	constructor(id) {
		this.id = id;
	}
	balance() {
		return 100;
	}
}

const acc = new Account("A1");
const clonedAcc = structuredClone(acc);

console.log(clonedAcc.id); // "A1" (数据完整)
console.log(clonedAcc instanceof Account); // false (原型丢失)
console.log(typeof clonedAcc.balance); // "undefined" (方法不存在)
```

克隆后的产物是一个 Plain JavaScript Object（字面量对象）。若业务代码后续调用类成员方法，将抛出 `TypeError: clonedAcc.balance is not a function`。

### 4. 循环引用与富类型的图拓扑保留

结构化克隆内部维护了一个访问备忘表（Memory Hash Table）。
当遇到自身引用自身、或者多层循环嵌套时，算法能够识别已经处理过的节点指针，在目标副本中精确建立对应指向，而不会陷入栈溢出崩溃。

```js
// 不变量：同一源节点在克隆图中只映射为一个目标节点
const nodeA = { name: "A", date: new Date() };
const nodeB = { name: "B", peer: nodeA };
nodeA.peer = nodeB; // 构造循环引用图

const clonedGraph = structuredClone(nodeA);
console.log(clonedGraph.peer.peer === clonedGraph); // true，图拓扑结构完美还原
console.log(clonedGraph.date instanceof Date); // true
```

### 5. Transferable 对象的零拷贝所有权转移

在高性能多线程通信中，深拷贝数十兆的二进制大对象（如 WebGL 纹理、音视频采样 Buffer）会消耗大量 CPU 与内存。
`structuredClone` 第二个可选参数支持 `transfer` 数组：

```js
// 不变量：transfer 后源 buffer 的 byteLength 归零，所有权唯一
// 分配 8 字节的二进制内存缓冲区
const rawBuffer = new ArrayBuffer(8);

// 转移所有权给克隆体
const payload = structuredClone({ data: rawBuffer }, { transfer: [rawBuffer] });

console.log(rawBuffer.byteLength); // 0！原内存被彻底“脱水”掏空
console.log(payload.data.byteLength); // 8！新对象直接接管底层物理内存
```

该操作是常数级 \( O(1) \) 的指针移交，底层物理内存无需发生任何字节拷贝，是 Node.js Worker 线程间传递大载荷的核心基石。

## §3 选型看复制后还需要保留哪些不变量

在实际架构中，应根据场景选择最合适的复制策略：

| 业务场景 | 推荐方案 | 核心理由 |
| --- | --- | --- |
| 纯 DTO、JSON 数据持久化或日志清洗 | `structuredClone()` | 安全保留 `Date` 与基础类型，杜绝意外内存引用 |
| 包含类方法、领域实体的领域模型 | 手写 `clone()` 方法或工厂拷贝 | 显式重新绑定原型链与依赖注入 |
| 跨 Worker 线程传输二进制大文件 | `structuredClone(obj, { transfer })` | 零拷贝内存移交，保护主线程 GC 与吞吐 |
| 极低延迟要求下的浅层更新 | 展开运算符 `{ ...obj }` | \( O(1) \) 纳秒级完成，仅拷贝最外层引用 |

> **表 2**：复制策略按“是否需要保留原型与方法”和“是否跨线程移交二进制”划分适用边界。

## §4 五项断言覆盖语义，不覆盖性能

本机制在 `experiments/node-clone-semantics/clone.mjs` 中通过 Node.js 原生运行了 5 项断言：

- 断言 C1：嵌套数组深层隔离，修改克隆体对原件零影响。
- 断言 C2：包含匿名函数的值被严格拦截，抛出 `DataCloneError`。
- 断言 C3：类实例克隆后 `instanceof` 返回 false，成员方法丢失但数据字段完好。
- 断言 C4：包含 `Date`、`Map` 与自身循环引用的复杂对象正确还原类型与拓扑。
- 断言 C5：传递 `transfer` 参数后，原始 `ArrayBuffer` 字节长度确定性变为 0，目标对象完整接管 8 字节。

## 总结与重点回溯

JSON 往返把复制压缩成字符串契约，因此只能保住 JSON 可表达的类型与无环结构。`structuredClone` 把复制提升为结构化克隆算法，保留富类型与循环图，但明确拒绝函数、切断类原型，并通过 `transfer` 将二进制复制改为所有权移交。

因此选型判据不是“哪个 API 更深”，而是“复制后还需要哪些不变量”：纯数据用 `structuredClone`，依赖原型与方法用显式 `clone()`，跨 Worker 大载荷用 `transfer`。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 深层内存隔离 | 源对象属于结构化可克隆类型 | §2.1 | 代码块 / 实验 C1 |
| 函数值显式拒绝 | 对象中含闭包或方法 | §2.2 | 代码块 / 实验 C2 |
| 类原型退化 | 克隆后不再调用成员方法 | §2.3 | 代码块 / 实验 C3 |
| 循环图拓扑保留 | 图中不含函数等不可克隆节点 | §2.4 | 代码块 / 实验 C4 |
| 二进制零拷贝移交 | `transfer` 后源端不再使用该 buffer | §2.5 | 代码块 / 实验 C5 |

> **表 3**：五项语义的成立前提与失效边界，按正文位置和实验断言反查。

## 参考资料

- MDN Web Docs: `structuredClone()` (<https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone>)
- HTML Living Standard: Structured Cloning Algorithm (<https://html.spec.whatwg.org/multipage/structured-data.html#structured-cloning>)
- Node.js Documentation: Transferable Objects in Worker Threads (<https://nodejs.org/api/worker_threads.html#portpostmessagevalue-transferlist>)
- 站内对照：Node.js 原生 SQLite 与参数化绑定，`/writing/node-sqlite-builtin`
- 架构演进：SharedArrayBuffer 与 Atomics 无锁多线程通信，`/writing/node-shared-memory-atomics`

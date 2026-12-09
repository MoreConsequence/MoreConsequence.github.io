---
title: "用一份 schema 统一校验、类型与错误路径"
description: "用同一份 ToolCall schema 对照手写守卫、Zod 根入口和 zod/v4 named imports：当前 esbuild 0.28.0 本机输出分别为 619B、327428B 和 68099B raw，并补上同语义性能 benchmark（合法路径 zod/v4 约慢一个数量级，非法路径约慢 5 倍）。"
publishedAt: "2026-08-16"
updatedAt: '2026-12-08'
tags: ["TypeScript", "后端", "接口", "schema"]
draft: false
featured: false
series: "从 Go 到 TypeScript"
---

**TL;DR：** schema 的价值不是少写几行 `typeof`，而是让运行时校验、静态类型和错误路径从同一份协议定义出来。本机实测显示，同一个库的不同入口会带来数倍 bundle 差异；合法路径的解析吞吐比手写守卫低约一个数量级，非法路径差距约 5 倍。这份成本值得付的前提是它落在信任边界上，而不是进程内热循环里。

## 前言

手写 ToolCall 协议通常同时存在三份描述：TypeScript union、运行时字段检查、错误字符串。改了 `kind` 分支却漏改其中一份，编译器不一定能发现；三份同时改对，也只对齐了这一轮，下一轮仍然会漂移。本文把这三份描述收敛为一份 schema，并回答两个容易被跳过的问题：收敛之后的 bundle 代价是多少，热路径上的解析成本又该怎样度量。

当前工件给出的是有边界的本机证据：固定的 Node 24.19.0、Zod 4.4.3、esbuild 0.28.0，固定的 browser/ESM、minify、ES2022 参数。三种入口的 raw 体积从 619B 到 327428B，同语义 benchmark 中合法路径的 zod/v4 比手写守卫慢约一个数量级。数字只用于支撑取舍，不用于预测读者机器上的绝对值。

> **核心命题卡**
> - **核心问题**：运行时校验、静态类型和错误路径能否由同一份协议定义生成，又需要为这份统一付出多少体积与吞吐成本？
> - **核心判断**：schema 只在不可信输入的信任边界上赢；入口选择由 bundler 实测决定，解析成本只在解析频率足够高时才值得写进设计评审。
> - **适用边界**：适用于 LLM、HTTP、队列等外部输入与多方共享协议；进程内已校验对象直接使用类型；本文数字仅约束所列版本、参数与本机单次运行。
> - **关键证据**：`experiments/ts-interface-schema/scripts/bundle-sizes.mjs` 的三种入口 raw 体积（619B / 327428B / 68099B）与 `bench/run-bench.mjs` 的同语义 benchmark（合法路径 zod/v4 约为手写的 0.09–0.10x），证据归档于 `evidence/typescript-interface-schema-zod-bench/2026-08-19-local/`。

---

![TypeScript 接口边界三合一：Zod Schema 同时负责运行时校验、静态类型推导与精准错误路径](../../../public/images/typescript-runtime-zod-schema-validation.svg)

> **图 1**：同一份 schema 同时承担运行时校验、静态类型推导与结构化错误路径，三者不再各自维护。

## §1 手写守卫会让类型、校验与错误字符串三份真相漂移

手写守卫的问题不是写起来麻烦，而是它和类型、错误字符串之间没有强制绑定。下面这段代码把值层解析和类型推导都交给同一份 schema：

```ts
// 值层用 named imports，避免把整个 zod 根入口打进 bundle
import { discriminatedUnion, literal, object, string } from "zod/v4";
import type * as z from "zod/v4";

// 不变量：kind 是判别字段，每个分支必须给出唯一的 literal，否则联合收窄失效
const ToolCallSchema = discriminatedUnion("kind", [
  object({ id: string(), kind: literal("lookup_order"), orderId: string() }),
  object({ id: string(), kind: literal("get_stock"), sku: string() }),
  object({ id: string(), kind: literal("cancel_order"), orderId: string() }),
]);

// 不变量：类型只能从 schema 推导，不得手写一份与运行时校验并行的接口
type ToolCall = z.infer<typeof ToolCallSchema>;
```

这里的 `z` 是 type-only namespace，不会把一个运行时的 `z` 对象带进 bundle；值层使用 named imports，类型层使用 `z.infer`。早期版本在 named imports 之后直接写 `z.infer`，作用域里并没有 `z`，代码块无法通过 `tsc --noEmit`；拆成两行导入后，同一个文件既能被类型检查，也能被 bundler 正确摇树。

![Zod 运行时校验机理：parse vs safeParse、类型推导与 JIT 高性能转换](../../../public/images/zod-parse-vs-safeparse-jit-transform.svg)

> **图 2**：parse 与 safeParse 的差别只在失败如何交付，类型推导与 JIT 转换建立在同一份校验合同上。

## §2 体积差异必须先钉死入口与压缩口径

`experiments/ts-interface-schema/scripts/bundle-sizes.mjs` 用 esbuild API 对三个 entry point 统一设置参数；口径不一致的字节数没有比较意义。

```text
bundle=true, minify=true, format=esm, platform=browser,
target=es2022, treeShaking=true, write=false
# 不变量：三个 entry 共用同一组参数与同一份依赖锁，否则 raw 与 gzip 字节数不可比
```

Node 24.19.0、Zod 4.4.3、esbuild 0.28.0 本机一次输出如下：

| entry | raw | gzip | brotli | metafile inputs |
| --- | ---: | ---: | ---: | ---: |
| manual | 619 B | 258 B | 222 B | 1 |
| `zod` root | 327428 B | 64687 B | 54034 B | 80 |
| `zod/v4` named imports | 68099 B | 18931 B | 16840 B | 81 |

> **表 1**：根入口把整张导出图带进 bundle，named imports 的收益要靠实测确认，不能靠推断。

运行方法：

```bash
# 安装锁定依赖并复跑类型检查与体积实验
# 不变量：先 npm ci 再测量，依赖版本漂移会直接改变 raw 与 gzip 字节数
cd experiments/ts-interface-schema
npm ci
npm run typecheck
npm run bundle:sizes
```

这些数字是当前依赖锁、构建参数和本机一次运行的证据，不是所有 bundler、target 或压缩器的普遍结果。Node 后端直接从 `node_modules` 加载依赖时，不应把 browser bundle 字节数当成服务内存或请求延迟。

## §3 结构化错误的增量是 path 与 code

`main.ts` 对同一批坏输入同时运行手写守卫和 schema，差异集中在结构而不是措辞：

```text
# 不变量：结构化错误必须保留 path 与期望/实际类型，才能被下游消费
输入缺 orderId
手写: orderId missing
zod : [{"path":"orderId","msg":"Invalid input: expected string, received undefined"}]

输入 id 类型错误
手写: missing id/kind: {"id":42,...}
zod : [{"path":"id","msg":"Invalid input: expected string, received number"}]
```

对人来说，两种错误都能开始排查；对 Agent 来说，`path`、期望类型和实际类型可以直接进入下一轮修正。这个收益成立的前提是错误对象仍被当作不可信输入处理：库内部的 message 不是跨版本稳定 API，服务对外应继续包一层自己的 `error.code`。

## §4 schema 只在不可信输入的信任边界上赢

| 场景 | 选择 | 原因 |
| --- | --- | --- |
| LLM/HTTP/队列输入 | schema | 外部数据必须运行时验证，错误需要结构化消费 |
| 多方共享协议 | schema + 自有错误合同 | 减少类型/校验/文档漂移 |
| 进程内已验证对象 | 直接使用类型 | 再次解析只增加 CPU 和代码路径 |
| browser 体积敏感 | 比较入口 + 实测 bundle | named import 是否有效由 bundler 和库的导出结构决定 |
| 热路径性能敏感 | 先 benchmark | 本机同语义 benchmark 见第五节，倍数有边界地使用 |

> **表 2**：schema 的收益与成本都随信任边界变化，进程内对象与体积敏感路径需要不同的默认值。

这张表给出的不是语法偏好，而是成本落在哪里：解析次数越少、输入越可信，schema 的边际收益越低；反过来，只要输入跨过一次不可信边界，结构化错误就已经值回解析开销。

## §5 同语义 benchmark 把成本钉在解析频率上

性能结论不能停在“先跑 benchmark 再下结论”，必须给出可复跑的口径。`experiments/ts-interface-schema/bench/run-bench.mjs` 用同一批输入（合法 `lookup_order`、orderId 类型错误）分别跑手写守卫和 `zod/v4` named import 的分离式解析，每轮 2,000,000 次、预热 100,000 次，Node 24.19.0、Zod 4.4.3 本机连续两次：

| 输入 | 手写守卫 | zod/v4 | 倍数（zod/手写） |
| --- | ---: | ---: | ---: |
| 合法 | ~194–216M ops/s | ~20.2M ops/s | ≈0.09–0.10x |
| 非法（type mismatch） | ~0.51M ops/s | ~0.10M ops/s | ≈0.19–0.20x |

> **表 3**：合法路径的差距来自通用校验管线的固定开销，非法路径由 throw 与错误对象构造主导，倍数随失败形态变化。

合法路径 zod 比手写慢约一个数量级；非法路径两者都受 throw 与错误构造主导，差距缩到约 5 倍。这个差异不构成“Zod 不好”的结论——它买的是结构化 path、code、错误对象和多语言互操作，不是单对象解析的绝对吞吐。

取舍落在解析频率乘以解析成本是否值得放在热路径上。每秒只解析几百个对象时，20M ops/s 远够用；inner-loop 每秒解析百万级对象时，这 10 倍差距就该写进设计评审。原始输出、脚本与环境见 `evidence/typescript-interface-schema-zod-bench/2026-08-19-local/`；单核同步解析、不含 JSON.parse 与网络 IO，倍数不是跨机器常数。

## 总结与重点回溯

单一事实源成立：schema 可以同时产出运行时校验和 TypeScript 类型，协议漂移从“记得改三处”变成“只改一处”。但统一描述本身不解决性能问题，入口选择、解析频率和错误码合同仍要各自给证据。

本文的边界也必须一起读：体积数字绑定了 esbuild 参数与依赖锁，性能倍数绑定了本机单核、2M 次每轮、不含 IO 的同步解析。换一个 bundler、换一个运行时，或者把解析放进网络请求里，结论都可能反转。

- named imports 与 root import 在本次 esbuild 参数下产生不同 bundle，压缩口径与 metafile 输入数已保存。
- 错误 `path/code/message` 对 Agent 修正有用，但外层错误码仍需由服务自己稳定化。
- schema 的成本随解析频率线性放大，进程内已校验对象的重复解析只增加 CPU 与代码路径。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| schema 同时生成校验与类型 | 类型必须由 `z.infer` 推导，手写接口会重新制造漂移 | §1 | 图 1、图 2 |
| 入口选择决定 bundle 体积 | 结论绑定 esbuild 0.28.0 与当前依赖锁，换 bundler 需重测 | §2 | 表 1、`bundle-sizes.mjs` |
| 结构化错误可被 Agent 消费 | 库 message 不是稳定 API，需外层自有 `error.code` | §3 | 错误输出对照 |
| schema 只在信任边界上赢 | 进程内已校验对象与 browser 体积敏感路径默认不用 | §4 | 表 2 |
| 解析成本必须实测 | 倍数绑定本机单核、2M 次每轮、不含 JSON.parse 与 IO | §5 | 表 3、`run-bench.mjs` |

> **表 4**：五条判据把统一描述、入口体积、错误结构与解析成本分开；任一条脱离口径，数字就不再有比较意义。

复现顺序是先 `npm run typecheck` 和 `npm run bundle:sizes`，再 `node bench/run-bench.mjs`；把输入边界、构建参数和 benchmark 口径钉住之后，库的成本才有可讨论的单位。

## 参考资料

- [Zod API documentation](https://zod.dev/api)
- [esbuild：API options](https://esbuild.github.io/api/)

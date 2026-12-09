---
title: "Tree Shaking 在 CJS、sideEffects 与动态 import 下的边界"
description: "Tree Shaking 依赖静态可分析的模块边界，但 CJS、sideEffects 元数据和动态 import 破坏边界的方式不同。固定 esbuild 0.28.0 的合成实验把同一份 used/unused 模块压成 ESM 56B、CJS 964B，并明确这个结果不能外推成 lodash 的固定倍数。"
publishedAt: "2026-08-07"
updatedAt: '2026-12-07'
tags: ["前端", "打包", "性能", "构建"]
draft: false
featured: false
series: "前端全景手记"
---

**TL;DR：** Tree Shaking 的前提是**模块边界和副作用都足够静态**：打包器要知道哪个 export 被引用，也要知道删掉模块会不会改变执行结果。CJS、`sideEffects` 声明和动态 `import()` 都会破坏这个前提，但破坏方式不同。锁定 esbuild 0.28.0 的合成实验把同一份 used/unused 模块压成 ESM 56B、CJS 964B；这是边界示例，不是 lodash 的固定倍数。优化顺序是先证明模块形状与副作用，再谈换库。

## 前言

Tree Shaking 常被当成构建器里的一个开关，但它不是开关，而是一组静态可证明性条件：被引用的 export 可以被定位，未被引用的模块可以安全删除。任何一条不成立，摇树的上限就被压低。

本文把三个常见边界拆开：CJS 运行时导出、`package.json` 的 `sideEffects` 声明、以及动态 `import()` 的路径拼接。它们破坏的不是同一条前提，因此对策也不同。

> **核心命题卡**
> - **核心问题**：Tree Shaking 在什么模块形状与副作用声明下才成立，CJS、`sideEffects` 与动态 `import()` 分别破坏了哪条前提？
> - **核心判断**：摇树上限由可证明的静态模块边界决定；CJS 削弱逐 export 合同，错误的 `sideEffects: false` 会删掉真实副作用，路径拼接让分块边界不透明。
> - **适用边界**：面向 ESM 构建链的体积分析；真实库的体积结论必须绑定 bundler、版本、entry、target、minify 与压缩算法。
> - **跳读索引**：静态分析模型 → §1；四类边界 → §2；合成实验 → §3；调优顺序 → §4；结论边界 → §5；判据反查 → 总结。

---

![ESM 静态分析、Dead Code Elimination 与 package.json sideEffects 摇树优化](../../../public/images/tree-shaking-esm-side-effects-dce.svg)

> **图 1**：Tree Shaking 的三个前提——export 可定位、删除不改变执行结果、分块边界可静态枚举——任一不成立都会压低可删除体积。

## §1 摇树器只认静态模块边界

构建工具（webpack / rollup / esbuild）在编译期对每个模块做三件事：解析 ES 模块的导出表、收集“被引用的 export 名”、把没用到的函数按 DCE 剪掉。

```mermaid
%% 不变量：只有静态可判定的引用才能删除，CJS 边界会保留无法证明未使用的导出
flowchart LR
    A["import { throttle } from 'lodash'"] --> B["静态分析该文件导出表"]
    B --> C1["throttle → 保留"]
    B --> C2["其余几百个函数 → 想摇"]
    C2 -->|"被 CommonJS 边界挡着"| X["可能保留更多模块代码"]
```

> **图 2**：打包器先解析导出表、再匹配被引用的 export，最后才对未被引用的函数执行 DCE；CJS 边界会让第二步失去逐 export 的静态合同。

问题在于 CJS 的 `module.exports = {}` 通常把导出关系藏在运行时对象里。打包器可以对部分 CJS 做启发式分析，但不能像 ESM 那样拥有稳定的逐 export 静态合同；因此常见结果是保留更多模块初始化和未使用代码。**“CJS 一定全量进包”过于绝对，正确说法是：CJS 让细粒度 Tree Shaking 失去静态保证，最终体积必须由目标 bundler 和版本实测。**

![ESM 静态语法分析与死代码消除 (DCE)：构建期 AST 摇树算法](../../../public/images/es-module-static-analysis-tree-shaking.svg)

> **图 3**：ESM 的静态语法让打包器在构建期就能建立 export 依赖图，这是后续 DCE 与跨模块摇树的前提。

## §2 四类边界分别破坏哪条静态前提

把代价记成四个账，关键是分清每一类破坏的是“export 可定位”还是“删除安全”。四个账的对策不能互相替代。

1. **从 CJS 拿进来（`import { x } from 'cjs-lib'`）**：模块导出对象通常要整体执行，bundler 只能保守处理。对策是优先选择有清晰 ESM entry、export map 和 side-effect 说明的包；文件级路径可能有效，但不能把“换一个 import 写法”当成所有库的保证。

2. **`sideEffects` 边界**：包在 `package.json` 声明 `"sideEffects": false`，是在承诺“未被引用的模块可以不执行”；也可以用数组保留 CSS、polyfill 等例外。缺失元数据不等于每个 export 都不能摇，错误声明 `false` 才是更危险的 bug：模块顶层注册、全局 patch 或样式导入可能被删掉。这个字段是语义合同，不是体积开关。

3. **动态 `import()` 路径拼接**：`import('./views/' + name + '.js')` 的候选集合需要由 bundler 推断；有的工具会生成 context chunk，有的直接拒绝，有的要求显式映射。它不必然“全量进一个包”，但会让分块边界和可删除 export 变得不透明。对有限路由使用字面量映射，才能把每个候选分块和加载失败语义写清楚。

4. **副作用被误删**：反之，`"sideEffects": false` 是打包器对你的承诺——若库在模块顶层偷偷干过事（打日志、写 window、垫 polyfill），它会被真删，bug 就从构建期混进你的应用。别为了脚本指标随便给库声明 false。

![package.json sideEffects 声明对 Webpack/Rollup 模块剔除的影响](../../../public/images/side-effects-flag-package-json-dce.svg)

> **图 4**：`sideEffects` 声明是删除许可，而不是体积开关；错标 `false` 会把模块顶层的真实副作用一并抹掉。

| 边界 | 被破坏的前提 | 可观测症状 | 对症动作 |
| --- | --- | --- | --- |
| CJS 运行时导出 | 逐 export 静态合同 | 保留更多初始化与未用代码 | 选带 ESM entry 与 export map 的包，实测体积 |
| `sideEffects` 缺失或误声明 | 删除是否改变执行结果 | 缺失时偏保守；误标 `false` 会删真实副作用 | 把声明当语义合同维护，保留 CSS/polyfill 例外 |
| 拼接式动态 `import()` | 分块边界可静态枚举 | 候选集合不透明、失败路径不清 | 改字面量映射，分别验证初始包与异步 chunk |
| 顶层副作用 | 未引用模块可安全不执行 | 打日志、写 window、垫 polyfill 被删 | 审查顶层副作用，不随意声明 `false` |

> **表 1**：四类边界破坏的静态前提不同，因此不能统一归因为“摇不动”。

## §3 合成实验量化 CJS 与 ESM 的删除差异

```bash
# 不变量：固定 lockfile 与入口，只切换模块格式，才能把差异归因到 CJS 边界
cd experiments/ts-interface-schema
npm ci
node scripts/tree-shaking-boundary.mjs
```

仓库里的固定入口会得到：

```text
# 不变量：体积对比必须锁定 bundler、入口与压缩配置，否则数字不可比
# 口径：esbuild 0.28.0、ESM/browser/ES2022/minify 下的 raw 字节数
entry  raw_bytes
cjs    964
esm    56
```

这是合成库在 esbuild 0.28.0 下的 **17.2 倍**差异；它只证明 CJS 边界让未使用导出更难被删除，不证明真实 lodash、webpack 或 Rollup 都会得到同一个倍数。若文章要给真实库的体积结论，必须把库版本、entry、target、minify、压缩算法和 metafile 一起保存。

## §4 调优顺序应先修边界再换库

真正有效的不是“多上怪招”，而是把 import 边界整理干净：

1. 先自查各自建包的 `sideEffects` 声明和真实顶层副作用；
2. 对目标依赖做固定版本、固定入口的 bundle 对照，再决定是否换成 ESM entry；不要把 `lodash`→`lodash-es` 这样的迁移当成无条件收益；
3. 把拼接式动态 `import()` 改成显式字面量映射，并单独验证初始包、异步 chunk 和失败路径。

## §5 体积结论只在固定配置下成立

当前实验只覆盖 CJS 与 ESM 的静态入口，不覆盖真实 lodash、CSS side effect、dynamic import context、HTTP 缓存或 gzip/brotli。raw 结果绑定到 Node 24.19.0、esbuild 0.28.0 和当前 lockfile；换 bundler、target 或库版本都应重新运行，而不是沿用 17.2 倍。

---

## 总结与重点回溯

摇树最容易发挥作用的前提是**静态、可证明安全的模块边界**：CJS 导入、含副作用的模块和动态路径都会削弱这个保证，但具体保留多少仍由 bundler 和配置决定。省体积的办法不是调一个“摇树开关”，而是让每一条 import 都落在可静态分析的边界上，并把副作用声明当作合同维护。

先运行仓库实验，再对目标生产依赖建立同样的固定入口；记录 raw/minified/gzip/brotli、metafile 输入和副作用声明。无论摇树多聪明，也只能删除它能证明安全的代码。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 摇树只删除静态可证明未使用的 export | 需 ESM 导出表与可解析引用；CJS 运行时对象削弱合同 | §1 | 图 2、图 3 |
| CJS 边界让细粒度摇树失去静态保证 | 部分 bundler 可启发式分析，结果必须实测 | §1、§2 | 图 1、表 1 |
| `sideEffects: false` 是语义合同而非体积开关 | 仅在模块确实无顶层副作用时成立；误标会删真实逻辑 | §2 | 图 4、表 1 |
| 拼接式动态 `import()` 让分块边界不透明 | 字面量映射可恢复可枚举性与失败路径 | §2 | 表 1 |
| 合成实验的 17.2 倍只属于固定配置 | 绑定 esbuild 0.28.0、入口与 lockfile；换配置需重跑 | §3 | 图 1 |
| 体积是构建配置的函数 | 换 bundler、target 或库版本都应重新测量 | §5 | — |

## 参考资料

1. Webpack 官方指南：Tree Shaking—— https://webpack.js.org/guides/tree-shaking/
2. Webpack：`sideEffects` 字段—— https://webpack.js.org/guides/tree-shaking/#mark-the-file-as-side-effect-free
3. MDN：ES Modules—— https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Modules
4. esbuild：Tree shaking API—— https://esbuild.github.io/api/#tree-shaking
5. Rollup 官方文档：Tree-shaking—— https://rollupjs.org/javascript-api/#tree-shaking

实验入口：`experiments/ts-interface-schema/scripts/tree-shaking-boundary.mjs`；固定依赖、命令、环境和原始输出：`evidence/tree-shaking-comparison-costs/2026-08-16-local/`。

> 延伸阅读：模块系统为什么会卡在 CJS/ESM 的裂缝上，见[前端框架为什么这么乱](/writing/frontend-framework-history)；ESM 与渲染器的关系见[前端框架真正差在哪](/writing/frontend-framework-taxonomy)；JS 引擎如何解释与执行你 import 的代码，见[V8 加减法：一个 JS 引擎的五种包装](/writing/js-ecosystem-layers)。

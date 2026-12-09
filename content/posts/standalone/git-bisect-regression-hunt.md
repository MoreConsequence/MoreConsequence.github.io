---
title: "git bisect 亲手四步定位回归 判定脚本而非命令才是工程关键"
description: "本机构造 21-commit 回归仓库实战：bisect run 仅 4 次测试定位引入 bug 的提交。踩过的三个真坑——bisect 切工作区、路径解析、模块系统干扰——决定了判定脚本的写法。"
publishedAt: "2026-08-19"
tags: ["Git", "调试", "事故排查"]
draft: false
featured: false
---

**TL;DR：** `git bisect` 的二分定位能力人人会用，但**判定脚本**才是成败关键。本机构造 21 个 commit 的仓库，在 c21 引入 `add()` 的回归，`git bisect run` 仅 **4 次测试**（约 log₂21≈5）锁定 c21。

真正值得写下来的是踩过的三个坑。① **bisect run 的 cwd 是仓库目录，不是脚本所在目录**，脚本内的相对路径会叠出错层，必须用 `$0` 绝对化出 SCRIPT_DIR 再拼一切路径。

② 测试在任何 commit 上都要自洽，**不能用宿主仓库的模块系统**。本机博客仓库根 `package.json` 是 `type: module`，require 语义被污染，`add` 恒为 `undefined`，改成源码 eval 判定才稳定。

③ 二分的前提是“好→坏”单调；若脚本本身不稳定（偶发失败），结果直接失真。

工程结论：bisect 定位是**时间维度上的二分搜索**，判定脚本的质量决定定位精度，写脚本的时间永远花得值。

## 前言

`git bisect` 的命令三十秒就能学会，于是定位回归常被当成一条命令的事。真正决定成败的是判定脚本：cwd、模块解析与退出码任何一处不稳，二分都会把人带进死胡同。

本文用 21 个 commit 的本机仓库复现一次四步定位，并把三个踩过的坑收敛成可复用的脚本纪律与前置资产。

> **核心命题卡**
> - **核心问题**：当回归发生在历史提交中，如何用最小测试次数稳定锁定首个坏 commit。
> - **核心判断**：bisect 只是二分调度器，真正决定定位精度的是独立、稳定、退出码明确的判定脚本。
> - **适用边界**：好坏状态在提交序列上单调，且判定脚本在任意 commit 上可重复执行。
> - **跳读索引**：为什么二分 → §1；实验轨迹 → §2；三个真坑 → §3；工程制度化 → §4、§5

---

![git bisect 自动化回归猎杀 从人工排查到脚本驱动二分](../../../public/images/git-bisect-automated-regression-hunt.svg)

> **图 1**：bisect 把历史提交当作有序序列，判定脚本负责回答每个中点“好还是坏”。

## §1 bisect 是提交序列上的二分而不是代码上的

回归本质上是“某个 commit 改变了行为”。如果好/坏在 commit 序列上是单调的（一旦坏，后续都坏），那问题就变成“在提交历史里二分查找分界点”。bisect 做的事是取 bad 与 good 的中点 commit 检出、跑判定脚本、根据结果把范围折半。21 个 commit → 5 次以内（实测 4 次）。

关键认识：**二分的是“提交序列”，不是“代码”**。任何能区分好/坏的脚本都可以当判定器；bisect 不关心为什么坏，只关心“这个 commit 是好是坏”。

![git bisect 二分排查算法原理 O(log N) 快速定位引入 Bug 的首个 Commit](../../../public/images/git-bisect-binary-search-tree-flow.svg)

> **图 2**：每次判定把候选区间折半，定位次数由区间规模取对数决定。

## §2 4 次测试把 21 个提交收缩到单个坏点

实验仓库 `experiments/git-bisect-regression/` 含 21 个 commit：c1 实现 `add()`，c2–c20 逐步“重构”加注释，c21 引入回归——把 `+` 写成 `-`。判定脚本断言 `add(2,3)===5`，退出码 0=好、非 0=坏：

```bash
# 不变量：good 指向行为确定正确的提交，bad 指向首个可复现的坏点
git bisect start
git bisect bad HEAD          # c21 (坏)
git bisect good <c1>         # 好边界
git bisect run bash ../test.sh  # 退出码 0=好，非 0=坏
```

实测轨迹（4 次测试）：

| 次数 | 检出的 commit | 判定 | 剩余范围 |
| :--- | :--- | :--- | :--- |
| 1 | c11 | 好 | c12..c21 |
| 2 | c16 | 好 | c17..c21 |
| 3 | c18 | 好 | c19..c21 |
| 4 | c20 | 好 | c21 |
| — | **c21** | **first bad** | 定位 |

> **表 1**：4 次测试把候选区间从 21 个提交收缩到单个 c21。

## §3 判定脚本的三个真坑都来自环境假设

**坑 1：bisect run 的 cwd 是仓库目录，不是脚本所在目录。** `git bisect run bash ../test.sh` 时，cwd 一直是 repo 目录。脚本里写 `require("./repo/calc.js")` 或 `cd "$(dirname "$0")/repo"`，前者拼出 `repo/repo/calc.js`，后者从 repo 出发又叠一层 `repo`——第一版脚本因此把“找不到文件”当成“回归”，全部误判坏。

**铁律：脚本开头把 `$0` 绝对化得到 SCRIPT_DIR，用它拼一切路径；任何 `./`、`../` 相对路径都默认可疑。**

**坑 2：模块系统会污染判定。** 修好路径后，`require('./calc.js')` 时 Node 向上查找 `package.json` 命中博客仓库根（`type: module`），把被测文件当 ESM 加载——`module.exports` 失效，`add` 恒为 `undefined`，再次全部误判坏。

**解法：判定脚本不依赖运行时模块解析，直接读源码 eval 断言输出**——脚本只关心“行为对不对”，不关心“怎么加载对”。

```bash
# 不变量：判定只依赖被测源码的行为，不依赖 Node 的模块解析路径
node -e 'const fs=require("fs"); const m={exports:{}};
new Function("module","exports",fs.readFileSync(process.argv[1],"utf8"))(m,m.exports);
if(typeof m.exports.add!=="function"||m.exports.add(2,3)!==5) process.exit(1);' "$PWD/calc.js"
```

**坑 3：脚本必须处处退出码明确。** eval 里 `process.exit(1)` 是唯一“坏”信号；任何分支漏写 exit 都会导致默认 0 被判好，bisect 直接跑偏。**自查：手动在 good commit 与 bad commit 各跑一次脚本，确认双向都判对，再交 bisect run。**

![git bisect run 自动化脚本退出码规范 0 Good 1-127 Bad 125 Skip](../../../public/images/git-bisect-run-automation-script-exit-codes.svg)

> **图 3**：退出码是 bisect run 的唯一输入，0 判好、非 0 判坏、125 跳过不可判定提交。

## §4 判定成本决定 bisect 的定位速度

从事故排查角度，bisect 的价值可以拆成三个前置资产：

1. **判定脚本做“快判定”**：能跑单测就不跑集成，能读文件就不开服务。本实验中 eval 单文件 <5ms/次。生产事故里“坏”的判定可能是一条 SQL 或一次 HTTP 请求——脚本同样要能独立重放。
2. **好边界要选对**：good 一定选行为确定正确的 commit（如发布版 tag），别选“当时以为自己好的”。
3. **单调性不成立时留退路**：若坏并非从某 commit 开始一直坏（随机失败、依赖外部环境），`bisect run` 会把人误导进死胡同——这种情况改用 `git bisect skip` 让 bisect 跳过不可判定的 commit，或退化为人工抽查。

| 前置资产 | 事故时的作用 | 缺失后果 |
| --- | --- | --- |
| 发布 tag | 提供确定的好边界 | good 选错，二分从错误区间开始 |
| 快速判定脚本 | 单次测试成本低，二分次数可承受 | 每次测试拖长，定位窗口被拉大 |
| 单调性核验 | 保证好→坏分界唯一 | 偶发失败把二分引向死胡同 |

> **表 2**：bisect 的速度不取决于命令本身，而取决于好边界、判定成本与单调性这三项前置资产。

工程结论：**把“定位回归”的流程制度化**——每次合入都打 tag（好边界就绪）、每个模块一个可快速判定的断言（判定脚本就绪）、事故时不让新人靠眼力翻 diff。bisect 命令本身 30 秒能学会，真正值钱的是它的前置资产：单调的好/坏可判定性。

复现：`experiments/git-bisect-regression/`（仓库 + `test.sh` + 完整 commit 历史）；轨迹见 `evidence/git-bisect-regression-hunt/2026-08-19-local/`。git 二分算法跨版本稳定；判定脚本的本机坑（模块解析、相对路径）在 CI 或他人机器上同样成立，与具体 git 版本无关。

## §5 二分定位的纪律是脚本先行

这次实验本身的价值不只在“学会了 bisect”——四个正确 commit 之间我浪费了四轮，全部死于判定脚本的脆弱。二分搜索的前提（好/坏单调、判定确定）不会自动满足，是工程纪律把它变成现实：**每次被测对象必须先写好独立、稳定、有明确退出码的判定器**。

这个习惯迁移到任何“定位类”工作（A/B 回归、编译错误、性能劣化）都成立——先造出测量杆，再谈二分。

下一步可执行：给你正在维护的模块写一条 1 秒内的回归判定脚本（单测/黑盒断言），写进 `package.json scripts` 或 CI；下次发现回归时，`git bisect start` + `git bisect run npm run regression:fast`，全程不用翻 diff。

## 总结与重点回溯

bisect 把“定位回归”从线性翻 diff 变成对数级判定，但它只提供调度框架；判定脚本的路径、模块加载与退出码才是决定结果真伪的三道关口。把这三道关口固化成可复用的前置资产，二分才从一次性技巧变成事故排查的基础设施。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 好/坏状态在提交序列上单调 | 一旦坏后续都坏；偶发失败需 `bisect skip` | §1 / §3 | 图 2 |
| 判定脚本路径独立于 cwd | 用 `$0` 绝对化出 SCRIPT_DIR | §3 | 图 3 |
| 判定不依赖宿主模块系统 | 直接读源码 eval，绕开 `type: module` 污染 | §3 | 图 3 |
| 退出码语义明确 | 0=好，非 0=坏，125=skip | §3 | 图 3 |
| 先造测量杆再二分 | 单次判定够快且可重复 | §4 / §5 | 表 2 |

> **表 3**：核心判据、失效边界与正文证据的反查索引。

## 参考资料

- [git-bisect 官方文档](https://git-scm.com/docs/git-bisect)
- 本仓库实验：`experiments/git-bisect-regression/`（`test.sh` + 合成 repo）；原始输出：`evidence/git-bisect-regression-hunt/`

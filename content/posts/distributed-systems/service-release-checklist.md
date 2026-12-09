---
title: "发布清单不能替你证明上线，每一勾都必须绑定到可复核证据"
description: "把订单服务 01-06 的结论收敛为一张分层清单：本地可运行项与需要 PostgreSQL、Actions、staging、监控和回滚记录的外部项分开，避免把内存原型写成生产闭环。"
publishedAt: "2026-08-16"
updatedAt: "2026-08-17"
tags: ["发布", "检查清单", "工程实践"]
draft: false
featured: false
series: "把原理变成服务"
---

## 前言

发布清单最常见的失败，是把“记得做”当成“已经证明”。一列绿色复选框里，有的来自本机可重跑的测试，有的只是配置已经写好，还有的根本没实现。
本文按证据等级把清单分成三层，并为 source、build、deploy、runtime、recovery 五道闸门规定证据与缺失时的动作。最后一勾不是“全部完成”，而是“我知道还没证明什么”。

> **核心命题卡**
> - **核心问题**：发布清单究竟能证明上线完成，还是只能把每个勾绑定到一份可复核的外部证据？
> - **核心机制**：按证据等级把清单分成“本地可重跑、配置已写待在线证明、当前未实现”三层，并为 source / build / deploy / runtime / recovery 五道闸门各规定证据与证据缺失时的动作。
> - **适用边界**：只覆盖单进程订单服务教学原型与本地 gate；staging 版本回显、告警触发、回滚演练和 PostgreSQL 幂等仍需外部系统与故障注入记录。
> - **关键证据**：`experiments/service/docs/release-checklist.md`、Node 24.19.0 下 18 个 service 测试与非空 build、`evidence/service-ci-cd/2026-08-17-local/`、`evidence/service-testing-strategy/2026-08-16-local/`。

**TL;DR：** 清单的价值不是让人“记得做”，而是让每个勾都指向一份可以复核的证据。当前 `experiments/service/docs/release-checklist.md` 把本地教学原型能证明的内容，与需要持久化数据库、GitHub Actions run、staging smoke、监控和回滚演练的内容分开。现在能勾的是局部代码和测试，不能勾的外部项不会因为文章系列收官而自动变绿。


---

![发布清单与客观证据闸门：把每一项打勾与自动化机器证据强绑定](../../../public/images/service-release-checklist-evidence-gate.svg)

> **图 1**：清单每一项都要绑定一份机器可复核的证据，而不是人工勾选。

## §1 先按证据等级分层，而不是把所有项目都画成绿色

当前清单使用三种状态：

| 状态 | 例子 | 需要什么 |
| --- | --- | --- |
| 本地可重跑 | 18 个 service 测试、typecheck、build、双表容量 | 当前 checkout、固定 Node、完整命令和输出 |
| 配置已写、尚未在线证明 | Node 20/22/24 workflow、artifact upload | Actions run URL、job 日志、artifact 校验 |
| 当前未实现 | PostgreSQL 幂等、staging deploy、告警和回滚 | 外部系统、故障注入和恢复记录 |

> **表 1**：三种状态对应三种证据等级；只有本地可重跑的一项能立刻勾选。

清单不能把第二行和第三行改成第一行。它的第一条使用纪律是：勾选时写日期、commit、命令和 evidence 路径；没有证据就保留未勾。



![生产发布 Go/No-Go 严格核对清单：Schema 兼容、回滚预案、降级开关与监控就绪](../../../public/images/production-release-go-no-go-checklist.svg)

> **图 2**：Go/No-Go 检查必须覆盖 schema 兼容、回滚预案、降级开关与监控就绪。

## §2 代码层先检查不变量，不要只看启动成功

本地原型目前可以检查：

```text
# 不变量：以下条目只描述当前内存原型的可观察契约，勾选不代表持久化幂等
□ 输入失败统一返回 error.code/message/details
□ 同 key 同 body 只创建一个权威订单
□ 同 key 不同 body 返回 409
□ 100 并发 claim 的结果全部指向同一订单
□ orders 与 byKey 都不超过容量上限
□ 404 / 400 / 500 都进入对应 latency bucket
```

这些项目对应的是当前测试中的可观察行为。它们没有把 `Map` 变成持久化存储，所以清单另外列出重启、多实例、唯一约束、TTL 和未知结果重试，避免“本地幂等通过”被误读成“生产幂等完成”。

## §3 发布证据要覆盖 CI、依赖和构建产物

本地复核命令是：

```bash
cd experiments/service
npm ci                    # 不变量：依赖必须来自锁文件，避免本地版本漂移
npm run typecheck         # 不变量：类型检查独立通过，不能被测试结果掩盖
npm test                  # 不变量：测试数量与结果以本次真实输出为准
npm run build             # 不变量：构建成功只说明产物生成，不等于可部署
test -s dist/app.js       # 不变量：产物非空才能进入下一道闸门
```

这只能证明 Node 24.19.0 当前 checkout 能完成独立 typecheck、18 个测试和非空 build。根 workflow 的 Node 20/22/24 矩阵已经进入生效路径，但还没有本次任务对应的 Actions run；因此清单把矩阵和 artifact 归到“外部证据”，不在正文里写“已经兼容三版并部署”。

本地 service gate 的环境、命令和原始输出见 `evidence/service-ci-cd/2026-08-17-local/`；并发/冲突测试证据见 `evidence/service-testing-strategy/2026-08-16-local/`。两份快照都只证明本机与当前 checkout，不证明 Actions matrix、artifact digest、staging 或 production rollback。

把“发布完成”拆成闸门后，失败动作也必须跟着写出来：

| 闸门 | 必须留下的证据 | 证据缺失时的动作 |
| --- | --- | --- |
| source | commit、变更范围、数据库迁移版本 | 停止构建 |
| build | artifact 名称、digest、启动命令 | 不允许进入 staging |
| deploy | 环境、版本回显、迁移结果 | 停止放量，保留旧 artifact |
| runtime | health、ready、只读业务 smoke、错误/延迟指标 | 摘除新版本 |
| recovery | 回滚 artifact、流量切回时间、迁移兼容性 | 按预案恢复，不临时改库 |

> **表 2**：每道闸门必须留下什么证据、缺失时该做什么，必须一起写清楚。

建议把每次发布记录成机器可读的最小证据，而不是只在聊天里说“已上线”：

```text
# 不变量：release_id 必须能唯一回溯到 source_commit
release_id=service-2026-08-16.1
source_commit=<full-sha>
# 不变量：artifact 由 digest 标识，而不是 tag 或文件名
artifact_digest=sha256:<digest>
# 不变量：迁移版本显式登记，回滚代码不能代替回滚 schema
schema_migration=<expand-or-none>
staging_version=<version-endpoint>
smoke_result=<raw-output-path>
# 不变量：回滚目标在发布前确定，不能故障时临时挑选
rollback_artifact=<previous-digest>
```

其中 `schema_migration` 不能被“回滚代码”一笔带过。破坏性删列或改消息格式可能让旧版本无法启动；更稳的发布顺序是 expand（先加兼容结构）→ 双读/双写观察 → contract（最后清理旧结构），并把每一步的停止条件写进清单。



![数据库无停机迁移法：扩展与收缩 (Expand and Contract / Parallel Run) 阶段演进](../../../public/images/expand-and-contract-database-migration.svg)

> **图 3**：数据库无停机迁移分扩展与收缩两段；回滚预案要在发布前就有。

## §4 SLO 与回滚是运行记录，不是 Markdown 复选框

`/healthz` 只表示进程存活，`/readyz` 才有依赖准备语义；本地内存 store 的 ready 永远为 true。发布前还需要把这些问题带到真实环境：

- 可用性 good event 是非 5xx 还是业务成功，分母和窗口是什么；
- 真实端口、数据库和代理延迟是否进入 p99；
- 告警是否在故障注入时触发，又是否在 404 等正常业务流量下保持安静；
- 部署失败时如何停止流量、回到哪一个 artifact、迁移如何兼容旧版本。

没有 staging 版本回显、告警记录和一次回滚演练，清单最多只能证明“发布前问题被列出来了”。

发布控制面的最小时序应当能回答“哪一个版本正在接流量”：

```mermaid
sequenceDiagram
  participant CI
  participant Registry as Artifact registry
  participant Stage as Staging
  participant Router
  participant Prod as Production
  %% 不变量：staging 验证的 digest 必须与随后切换流量的 digest 相同
  CI->>Registry: publish digest
  CI->>Stage: deploy digest
  Stage-->>CI: version + smoke evidence
  %% 不变量：生产端点必须能回显当前接流量的 digest
  CI->>Prod: change traffic to digest
  Prod-->>CI: health/ready/business metrics
  %% 不变量：闸门失败时 Router 必须有可逆动作
  CI->>Router: stop or roll back if gate fails
```

> **图 4**：五道闸门逐级推进，任一闸门证据缺失就停在原地，不进入下一层。

如果 CI 没有 `deploy` 的真实输出、Router 没有可逆动作，或者生产端点不能回显 digest，流程就只能算“构建通过”，不能算“发布完成”。

## §5 清单的最后一勾是“我知道还没证明什么”

系列修订后的交付边界是：

1. 文章和实验提供本地可运行的代码、测试和命令。
2. CI 配置已经放到根目录并明确 service 工作目录，但在线 run 尚未纳入证据。
3. 订单服务仍是单进程教学原型，数据库、安全、部署、观测和恢复不在已完成范围。

读者可以复制这张清单到自己的服务，但应把每个 `[ ]` 绑定到真实输出，而不是照抄 `[x]`。如果一项不能给出证据路径，它就是风险条目，不是发布资格；如果回滚只写“重新部署旧代码”，还要补上 schema、缓存、队列和流量状态的兼容性。

## 总结与重点回溯

回到开头：发布清单不证明上线完成，它只把每个勾绑定到一份可复核的证据。本地可重跑、配置已写待在线证明、当前未实现是三种不同状态，混成一列绿色就是自欺。五道闸门里，deploy、runtime、recovery 的证据尚未进入仓库，因此准确说法仍是本地教学原型加 CI 设计。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据 |
| --- | --- | --- | --- |
| 清单项必须绑定可复核证据 | 人工勾选无法复算 | §1 | 图 1 |
| 三种状态不能混为一列 | 本地通过不等于在线通过 | §1 | 表 1 |
| 代码层先看不变量 | 启动成功不证明合同成立 | §2 | 正文 |
| 五道闸门逐级推进 | 前一闸门缺失不得进入下一层 | §3 | 表 2、图 4 |
| SLO 与回滚是运行记录 | 需要真实告警与故障注入 | §4 | 正文 |

> **表 3**：全文可复核判据及其成立前提；未列入此表的推断不应被当作结论。

## 参考资料

- [Google SRE：Service Level Objectives](https://sre.google/sre-book/service-level-objectives/)
- [GitHub Docs：Workflows](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflows)

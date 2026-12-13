---
title: "Workers AI GLM-5.3 跨租户 KV Cache 泄露复盘与 SGLang 三层防线"
description: "在 Prefill-Decode 分离推理架构下，单机调度器安全的“拒绝即置位 to_finish + 1-token 占位排空”语义在跨节点异步交接中失效：req.finished() 返回 False 使已拒请求进入 PD 队列，Prefill 仅传回 P0 一页 KV，Decode 却在全长预留页 P0..P7 上执行 Attention 并返回 HTTP 200。本文复盘 2026 年 8–9 月 Cloudflare Workers AI GLM-5.3 155 条跨请求 KV 暴露事件，对照 SGLang Issue #30233 与 v0.5.20–v0.5.22 修复链，拆解容量失配、准入硬拦截、双端延迟释放与页级所有权 Tag 四道防线的工程边界。"
publishedAt: "2026-12-03"
updatedAt: "2026-12-06"
tags: ["大模型推理", "KV Cache", "PD 分离", "多租户隔离", "SGLang", "故障复盘"]
draft: false
featured: false
series: "大模型后端架构与推理加速"
---

# Workers AI GLM-5.3 跨租户 KV Cache 泄露复盘与 SGLang 三层防线

**TL;DR：** PD 分离集群中，当对外上下文窗口大于 Prefill 物理 KV 池时，单机安全的 `set_finish_with_abort` 1-token 占位排空会演变为跨租户泄露：`req.finished()` 返回 `False` 使已拒请求进入 PD 队列，Prefill 仅传 `P0` 一页，Decode 却读取全长预留页 `P0..P7` 并回 200。根治须叠加准入硬拒绝、延迟释放与读前校验三层防线。

## 前言

2026 年 8 月 27 日至 9 月 9 日，Cloudflare Workers AI 的 `@cf/zai-org/glm-5.3` 模型发生 155 条跨请求 KV Cache 暴露事件，全部出现在超过 681,280 tokens 的长上下文请求中，且均以 HTTP 200 返回。[E-01][E-02][E-03]

这并非孤立的显存越界，而是“容量配置失配”与“单机占位排空语义在 PD 分离下失效”耦合放大的结果。把单节点自洽的错误处理假设跨节点外推，正是分布式推理最隐蔽的失效根源。[E-02][E-03][E-04]

> **核心命题卡**
> - **核心问题**：为何“输入超限应拒收”的请求未报错，反而在 HTTP 200 中混入他人上下文？
> - **核心判断**：单机 `set_finish_with_abort` 将错误写入 `to_finish` 并用 1-token 占位排空；PD 分离下 Router 已向 Decode 预留全长物理页，队列检查 `req.finished()` 返回 `False`，导致仅写 `P0` 的请求触发 Decode 读取 `P0..P7` 残留页。[E-03][E-04]
> - **核心不变量**：控制面拒收状态必须先于跨节点内存预留与队列准入生效；Decode 不得在未经“写完成与所有权校验”的物理页上执行 Attention。[E-06][E-09]
> - **适用边界**：事实锚定 Cloudflare 复盘与 SGLang Issue/PR（`v0.5.20`–`v0.5.22`）；闭源网关及暑期页级 Tag 原型仅按官方披露陈述。[E-01][E-09]
> - **跳读索引**：事故全景 → §1；根因链与页映射 → §2；被排除假设 → §3；三层防线 → §4；失效边界 → §5；总结 → §末

---

## §1 事故全景：155 条超长响应为何在 HTTP 200 下吐出他人上下文

Workers AI 于 2026 年 8 月 27 日上线 `@cf/zai-org/glm-5.3`，至 9 月 9 日修复的 14 天内共产生 **155 条**跨请求 KV Cache 暴露响应，全部发生在输入超过 **681,280 tokens** 的请求中，无恶意探测特征。[E-01]

这起事故之所以在常规监控中隐身两周，在于可观测指标的“全绿假象”：网关记录到合法 HTTP 200，推理节点无 OOM 崩溃也无 5xx 飙升，且因 Prefill 仅算 1 个占位 token，首字延迟反而略低于预期。[E-01][E-02][E-03]

| 时间节点（UTC） / 维度 | 关键事件与可观测事实 | 证据 |
| --- | --- | --- |
| **2026-08-27 ~ 09-09** | 上线至修复窗口累计 155 条异常响应，全数落入 `681,281–1,048,576` tokens 区间 | [E-01][E-02] |
| **2026-09-08 23:11** | 安全研究员 Gadi Evron（Knostic）经 HackerOne 报告长输入返回无关文本 | [E-01] |
| **2026-09-09 13:22 / 14:00** | 内部确认跨请求 KV 暴露，40 分钟内下线 `@cf/zai-org/glm-5.3` 路由 | [E-01] |
| **2026-09-09 19:40** | 完成配置修正与首轮缓解措施部署，恢复公网服务 | [E-01] |

> **表 1**：Workers AI GLM-5.3 跨请求 KV 暴露事件关键时间线与影响边界。

---

## §2 根因链拆解：容量失配与单机占位语义在 PD 交接中的耦合放大

单独看配置错误或单独看调度器状态机，都不足以直观解释“为何 155 条超长请求没有报错而是读到了别人数据”。两者必须放在同一条跨节点时序链上审视。[E-02][E-03]

![图 1 · 超长请求触发跨租户 KV 泄露的 PD 交接时序](/images/inference-kv-cache-tenant-isolation-fig-1.svg)

> **图 1**：当 Prefill 因超过 681,280 tokens 触发拒收时，单机语义的 `to_finish` 标记未同步阻断 PD 准入队列；Router 已向 Decode 预留的 `P0..P7` 全长空间中仅 `P0` 被新请求覆写，`P1..P7` 保留前序租户 KV 并参与 Attention 计算。

### 2.1 第一层诱因：对外 1,048,576 窗口与 Prefill 681,280 池的 367K 失配

Workers AI 为 GLM-5.3 对外配置了 **1,048,576 tokens** 的上下文窗口，但部署在 Prefill GPU 节点上的实际 KV Cache 池容量仅能容纳 **681,280 tokens**。这意味着所有处于 `681,281` 到 `1,048,576` tokens 之间的合法请求，在路由层均被放行，抵达 Prefill 节点后却必然触发超限拒收。[E-02]

上线前的发布校验强化了这一盲区：测试只验证了长上下文请求的 HTTP 状态码与吞吐指标，未校验模型生成文本的语义连贯性；工程团队同时误以为，一旦输入超过 KV 池上限，推理引擎会直接向客户端返回明确的错误响应。[E-02]

这种测试盲区具有很强的欺骗性。常规短文本压测永远不会跨越 681,280 tokens 阈值；而少数触及超长区间的冒烟测试只要仅断言 `HTTP 200` 与延迟指标，1-token 占位排空反而会以更低的首字延迟“顺利通过”验收。[E-02][E-03]

这种“网关声明窗口大于后端物理池”的错配，在单机部署时通常只会表现为客户端收到 400/500 报错；但在 PD 分离集群中，它成了高频触发下游状态机漏洞的持续流量开关。[E-02][E-03]

### 2.2 第二层放大器：单机安全的 1-token 占位排空在 PD 分离下反噬

要理解 SGLang 为什么会构造出“1-token 占位符”，必须先看单机连续批处理（Continuous Batching）调度器的内部约束。在单节点引擎中，一个请求进入校验或调度环后，直接从张量批处理结构中同步剔除会打乱索引映射，因此引擎倾向于让其走完一个轻量化排空周期。[E-03][E-04]

当 `validate_input_length` 判定超限时，SGLang 调用 `Req.set_finish_with_abort`，将拒收原因写入 `to_finish` 而非 `finished_reason`，并把 `origin_input_ids` 替换为单 token 占位符（Issue `#30233` 中为 `array("q", [0])`）。[E-03][E-04]

在单节点内部，这套设计完全自洽：请求以 1 个 token 的极低代价随常规 batch 排空，随后在单机结果回收点读取 `to_finish` 并向客户端吐出中止错误，既不浪费算力也不污染显存。[E-03][E-04]

一旦切换到 Prefill-Decode 分离架构，单机共享调度器的隐含前提不复存在，上述占位机制在三个跨节点交接点上依次失效：

- **全长页预留与拒收脱节**：Router 在转发请求前，依据完整 Prompt 长度向 Decode 节点发起 Bootstrap 预留（例如在 Cloudflare 复盘示例中分配 `P0` 至 `P7` 共 8 页）。Decode 此时并不知道 Prefill 即将拒收该请求。[E-03]
- **准入检查看漏了 `to_finish`**：Prefill 与 Decode 的准入队列在入队前调用 `req.finished()` 检查请求是否已终结；由于 `set_finish_with_abort` 只写了 `to_finish` 而未更新 `finished_reason`，`req.finished()` 返回 `False`，已拒请求带着 1-token 占位符被双双放行入队。[E-03]
- **单页写入与 `KVPoll.Success` 覆盖错误**：Prefill 仅对长度为 1 的占位符执行前向计算；在 `#30233` 揭示的传输路径中，`send_kv_chunk` 计算 `end_idx = min(fill_len, len(origin_input_ids)) = 1`，于是只向 Decode 发送了 `P0` 这一页 KV，并照常发出传输完成通知。[E-03][E-04]
- **终态被完成信号篡改**：`process_disagg_prefill_inflight_queue` 收到 `KVPoll.Success` 后，会用 `FINISH_LENGTH(length=0)` 覆盖原本的 `FINISH_ABORT`，使请求在控制面上彻底伪装成“Prefill 正常完成”。[E-04]

这四个环节共同制造了一次典型的分布式“裂脑”（Split-Brain）：Prefill 传输循环信任 `len(origin_input_ids) == 1`，因此只拷贝 `P0`；而 Decode 调度器信任 Router 初始分配的房间长度（`P0..P7`），因此把未写入的 `P1..P7` 纳入 Attention 掩码范围。[E-03][E-04]

两边各自依据本地可见状态做出了完全符合代码逻辑的判断，但跨节点契约在“实际写入页数”与“实际读取页数”之间撕开了一条静默裂缝。[E-03][E-04]

![图 2 · 容量失配下的 KV 页映射残留与修复后物理隔离布局](/images/inference-kv-cache-tenant-isolation-fig-2.svg)

> **图 2**：上栏对比了 681,280 池上限与 1,048,576 窗口失配如何在 Decode 侧形成 `P0`（新写）与 `P1..P7`（前序租户残留）的拼接窗口；下栏展示修复后的 2.04M 池配置、准入硬拦截与页级 Tag 校验闭环。

在 Decode 侧，GPU 显存页池出于带宽与吞吐考量，默认不会在每次请求释放时执行全量清零（zero-out）。物理页的生命周期依赖“下一个租户写入新 KV 时自然覆写”。[E-03]

当 Decode 收到 Prefill 发来的完成信号后，便严格按照 Router 最初预留的 8 页跨度执行 Attention。模型注意力机制在 `P0` 的单个占位 token 之后，无缝读取了 `P1..P7` 上残留的前序租户 KV 数据，并据此自回归生成后续 token，最终包装为 HTTP 200 返回给当前用户。[E-03]

### 2.3 社区早期的“乱码”镜像与生产环境的“跨租户泄露”

SGLang 社区早在 2026 年 7 月 6 日的 Issue `#30233` 中就记录了完全同源的底层机理。在 `0.5.11`（`GLM-5.2-FP8`、`mooncake` 后端）测试中，节点配置为 `context_len=1048576`、`max_total_num_tokens=284928`、`max_req_input_len=284922`。[E-04]

当测试输入达到 `284,937 tokens` 时，同样触发了 `set_finish_with_abort` 替换为 1-token 占位符，最终 Decode 在 **284,936 个未初始化 KV 槽位**上开始解码，输出大段无意义乱码（garbage）。[E-04]

两者的机理完全一致，差异仅在于测试环境的“冷池”与生产环境的“热池”。社区单次复现遇到的是尚未被他人写过的冷槽位，表现仅为输出乱码；而 Workers AI 高并发生产集群的 Decode 显存页正处于高频轮转复用状态，未覆写槽位里装满的正是上一个租户的真实 Prompt 与历史生成片段。[E-01][E-03][E-04]

| 失效模式 | 触发前提 | 跨节点传输/释放行为 | Decode 显存状态与外部表现 | 对应证据 |
| --- | --- | --- | --- | --- |
| **配置失配 + 占位误入队** | 对外窗口 > Prefill KV 池；`to_finish` 未阻断 `req.finished()` | `send_kv_chunk` 仅传 1 token（`P0`）；`KVPoll.Success` 覆盖 `FINISH_ABORT` | 热池读取 `P1..P7` 前租户残留并回 200；冷池输出乱码 | [E-01][E-03][E-04] |
| **Prefill 运行中中止竞态** | Grammar 拒收或批处理中途触发 `is_aborted` | 若未即时退休，仍可能进入 `send_kv_chunk` 与在途传输队列 | 产生半截 KV 传输与悬挂状态 | [E-05] |
| **RDMA 异步释放与 ID 复用竞态** | Decode 主动中止、传输超时或请求 ID 快速复用 | 无界尾部 RDMA 写入未排空即释放页；或新请求误消费陈旧中止确认 | 悬空 RDMA 覆盖新租户页或提前释放正在写入的物理页 | [E-07] |

> **表 2**：PD 分离架构下三类跨租户 KV 暴露与异步竞态失效模式在触发前提、传输行为与显存后果上的对照边界。

---

## §3 被排除的假设与单点止血的盲区：为何只调容量或只补 Prefill 无法根治

事故复盘最容易滑向两种偷懒结论：一是把问题归结为“配置错了容量”，二是以为在 Prefill 批处理结果里加一个 `is_aborted` 判断就能结案。沿着证据链逐一核查，这两种单点归因均无法封闭风险。[E-02][E-05][E-06]

### 3.1 被排除的假设：恶意攻击与纯配置失误论

首先被排除的是“外部攻击者利用特定构造 payload 主动探测邻近租户内存”。Cloudflare 对 8 月 27 日至 9 月 9 日期间 155 条受影响响应的日志审计表明，触发条件仅是“请求 token 数跨越 681,280 上限”，未观察到任何试探性或恶意利用模式。[E-01]

其次被排除的是“只要把 Prefill KV 池调大到覆盖上下文窗口就不再需要引擎改造”。Cloudflare 确实在修复中将 Prefill KV 池扩容至约 **2.04M tokens**（约上下文长度 `1,048,576` 的两倍），但这只消除了“长度超限”这一个触发源。[E-02]

只要引擎内部还存在其他准入前拒收或运行中中止路径（例如 Grammar 约束拒收、未来新增的配额校验或结构化输出校验），`set_finish_with_abort` 依然会被调用；只要 PD 队列入口不识别 `to_finish`，同样的“1 页写入 + 全长残留读”仍会重演。[E-05][E-06]

同理，单纯把长度拦截前移到 Router 网关也无法替代引擎级防线。一旦集群内存在异构显存规格的 Prefill 节点，或经过聊天模板与工具定义展开后的 token 数在引擎侧才最终确定，真正拥有物理池水位权威视图的仍然是 Prefill 调度器本身。[E-02][E-06]

### 3.2 *The Road Not Taken*：为何仅在批处理回收点止血（`#36988`）仍不够

2026 年 9 月 6 日合入、随 `v0.5.20` 发布的 SGLang PR `#36988`（`[VLM] Retire aborted disaggregated prefill results`）是第一道引擎级止血。[E-05]

该补丁在 `python/sglang/srt/disaggregation/prefill.py` 的 `process_batch_result_disagg_prefill`（含 chunked prefill 分支）与 grammar 拒收路径检查 `is_aborted(req)`。[E-05]

命中后，引擎立即调用 `_retire_aborted_prefill_result(req)` 释放 KV 与 Mamba 状态并流式返回中止，从而阻断后续 `send_kv_chunk` 与在途队列入队。[E-05]

然而，如果仅依赖批处理结果回收点拦截，架构上仍存在两项结构性缺陷：

- **无效的跨节点握手与页预留已发生**：请求在被批处理回收前已经历 Bootstrap 握手与 Decode 侧页预分配，不仅白白消耗 PD 队列资源，还将隔离安全押注在“所有中止路径都必定经过该回收分支”这一脆弱前提上。[E-06]
- **无法覆盖双端队列入口的早期状态分歧**：真正干净的边界必须设在 `PrefillBootstrapQueue.add` 与 `DecodePreallocQueue.add` 的准入闸门处；在任何 KV 分配、握手或前向计算发生之前，就将已拒请求剥离出 PD 状态机。[E-06]

### 3.3 入口硬拦截的精确边界：绝不能误杀“抢占恢复”请求

在队列入口直接拦截所有 `is_aborted(req)` 同样会引入新 Bug。2026 年 9 月 16 日合入（`v0.5.21`）的 PR `#38935`（`[PD] Do not admit intake-rejected requests to a PD handoff`）给出了精确边界。[E-06]

该补丁在 `utils.py:L1707-L1733` 定义了专用谓词 `is_unadmitted_reject(req)`，明确区分**准入前拒收**与**调度抢占重入**：[E-06]

```python
# python/sglang/srt/disaggregation/utils.py:L1707-L1733 (PR #38935, 3f8eb35)
def is_unadmitted_reject(req: Req) -> bool:
    # 1. 仅拦截控制面已标记中止（含 to_finish 延迟报错）、且尚未持有任何推理/交接资源的请求
    return is_aborted(req) and not (
        req.is_retracted  # 2. 已通过准入但因显存紧张被抢占撤回，等待重入
        or req.kv.holds_kv  # 3. 当前仍占用物理 KV Cache 页，不可按未准入直接清理
        or req.kv.holds_mamba  # 4. 当前仍持有 Mamba 状态槽位，需保留状态一致性
        or req.metadata_buffer_index >= 0  # 5. 已分配跨节点传输元数据缓冲区，正处于交接态
        or req.kv.retraction_backup is not None  # 6. 已保存抢占恢复上下文，属合法在途重入请求
    )
```

- **必须拦截的态**：`is_aborted(req)` 为真，且尚未持有任何推理或交接资源。命中后在 `prefill.py:L400-L407`（`PrefillBootstrapQueue.add`）与 `decode.py:L653-L659`（`DecodePreallocQueue.add`）调用 `scheduler.py:L3201-L3223` 的 `scheduler.retire_unadmitted_request(req)` 直接退休并回传原始错误。[E-06]
- **必须放行的态**：请求若带有 `is_retracted`、`holds_kv`、`holds_mamba`、`metadata_buffer_index >= 0` 或 `retraction_backup is not None` 任一标记，说明其属于因显存紧张被抢占（retract）后等待恢复的合法在途请求，严禁被当作未准入拒收误杀。[E-06]

这组排除条件揭示了分布式推理状态机的真实复杂度：在 PD 调度器里，同一个 `add()` 入口既服务于新请求的首次准入，也承载着被抢占回退请求的重新排队。[E-06]

此外，`DecodePreallocQueue.add` 入口仍需显式门控自身的 `is_retracted` 与 `is_rebootstrap` 参数，而不能仅靠嗅探 `req` 字段替代：当请求在 `seqlen <= 1` 阶段被抢占时，其 KV 已被释放且未创建 `retraction_backup`，资源标记本身无法区分该场景，必须由调用方显式声明重入意图。[E-06]

如果粗暴地把所有非正常态请求一律在 `add()` 处退回，高负载下触发显存抢占的合法长上下文请求就会被误杀；只有精确排除这五类持有或备份过状态的标记，准入拦截才能既防泄露又不破坏调度弹性：[E-06]

- **`is_retracted` 与 `retraction_backup is not None`**：标志该请求曾正常通过准入并执行过部分推理，仅因显存水位告警被调度器暂时撤回并保留了重入上下文。[E-06]
- **`holds_kv` 与 `holds_mamba`**：标志该请求当前仍实际占用 KV Cache 或 Mamba 状态槽位，若按未准入拒收直接清理会破坏在途状态一致性。[E-06]
- **`metadata_buffer_index >= 0`**：标志该请求已分配跨节点传输元数据缓冲区索引，属于正在参与或等待 PD 交接的合法请求。[E-06]

---

## §4 三层纵深防线：准入拦截、延迟释放与数据面读校验

解决“单机占位语义漏过队列”只是封闭了本次事故的直接触发链。在真实的 PD 分离集群中，客户端随时可能断连，Mooncake/NIXL 的 RDMA 写入随时可能超时或乱序，控制面状态机与数据面物理页之间仍存在异步时间窗。完整的工程防线必须按控制面、传输面与数据面逐层加固。[E-07][E-08][E-09]

![图 3 · PD 分离集群的三层纵深隔离边界与异步排空拓扑](/images/inference-kv-cache-tenant-isolation-fig-3.svg)

> **图 3**：三层纵深防御将安全契约下沉至各独立边界——第一层在准入前截断占位请求，第二层用有界批与双端延迟释放消除 RDMA 悬空写，第三层以校验和与页级 Tag 守住 Decode 读前最后防线。

### 4.1 第一层：接入侧断连保护 + 双端准入硬拦截

在进入推理引擎前，Cloudflare 在负载均衡层调整了客户端断连处理策略：当终端用户在生成过程中主动断开连接时，网关不再立即向后端发送硬中止指令，而是保持 Prefill 阶段运行至完成、保持 Decode 阶段运行至吐出首个 token 后再优雅关闭。这一策略直接消除了大量由网络抖动诱发的“在途半截传输中止”。[E-09]

这一层与引擎层形成互补：对于未进入后端的客户端早退，由网关兜底平滑收尾；对于已进入后端并触发准入拒收的请求，则由 `PrefillBootstrapQueue.add`（`prefill.py:L400-L407`）与 `DecodePreallocQueue.add`（`decode.py:L653-L659`）共同拦截。[E-06][E-09]

从成本权衡看，让客户端已断连的请求继续跑完 Prefill 并吐出首 token 看似浪费了少量算力，但在 PD 分离架构下，这相当于用可控的局部计算成本，换取跨节点状态机免于频繁陷入“中途强杀 → 异步中止竞态 → 残留页清理”的高风险分支。[E-09]

这一权衡同样存在显式边界：在突发高并发客户端断连潮（如上游网关重试风暴或批量取消）下，继续跑完 Prefill 与首 token 会持续占用 GPU 调度槽位（slot）与 KV 池空间，对后序正常请求的排队尾延迟形成挤压；因此该策略需配合连接级并发限流与超时上限，避免断连流量反过来放大队头阻塞（head-of-line blocking）。[E-09]

任何在准入阶段已被拒收的请求都会触发 `retire_unadmitted_request`，彻底切断 1-token 占位符进入 PD 握手的通道；即便请求在运行中因 Grammar 等原因被中止，`_retire_aborted_prefill_result`（`#36988`）也会在 `process_batch_result_disagg_prefill` 出口即时释放资源并阻断传输。[E-05][E-06]

### 4.2 第二层：有界 RDMA 传输与双端 Deferred Release

即使准入完全干净，跨节点 RDMA（Mooncake / NIXL）的异步特性仍可能制造隐蔽的释放竞态：如果 Decode 节点因超时或传输失败提前把预留页归还给空闲池并分配给新租户，而 Prefill 侧网卡队列里仍滞留着旧请求的在途 RDMA 写操作，新租户的 KV 页就会被迟到的网络写悄悄污染。[E-07]

如果不采取延迟释放，另一种朴素思路是在每次页释放时强制执行 GPU 显存全量清零；但对于动辄数百 GB 的高频 KV 池而言，同步清零不仅消耗宝贵的 HBM 带宽，也无法阻止“页已归还但网卡 RDMA 写入尚未落地”的异步覆盖。因此 SGLang 选择了有界传输与双端延迟释放路径，在 `v0.5.20` 至 `v0.5.22` 连续合入四个 PR：[E-07]

- **默认开启 Decode 延迟释放（`#41023`，Merged 2026-09-24，`v0.5.21`）**：覆盖 Mooncake 与 NIXL 后端，确保在传输未彻底排空前不提前释放 Decode 侧物理页。[E-07]
- **覆盖全部传输失败场景（`#41404`，Merged 2026-09-28，`v0.5.21`）**：将 Deferred Release 从仅覆盖 Decode 主动中止，扩展至所有 KV 传输失败路径。[E-07]
- **有界同步传输批（`#32758`，Merged 2026-09-08，`v0.5.20`）**：为 Mooncake 同步传输批次设置上限，防止单次超时在 RDMA 在途队列中留下无界尾部写入。[E-07]
- **每请求中止消息打标（`#37077`，Merged 2026-10-03，`v0.5.22`）**：为中止控制消息绑定请求级 Tag（并支持 MORI），防止连接或请求 ID 快速复用后误消费陈旧的排空确认。[E-07]

这四项传输层加固共同确立了一条异步边界原则：RDMA 控制面的“中止信号”与数据面的“物理页归还”之间，必须通过请求级唯一标识与显式排空等待强绑定，绝不能依赖隐式的时序巧合。[E-07]

不过，Deferred Release 本质上是用显存复用周转率换取隔离安全：当延迟释放窗口在高并发长文本或网络拥塞期间被拉长时，大量“待排空物理页”会短暂滞留在不可重分配状态，压低有效 KV 池周转率并推高新请求的排队等待延迟，因此必须与有界同步批（`#32758`）配合以锁定排空时间上界。[E-07]

### 4.3 第三层：Adler-32 传输校验与页级所有权 Tag 校验

前两层解决的是“控制流与释放时序不要出错”，但高安全边界不能只依赖控制面永不出错——数据面本身必须具备“一旦收到未写完或不属于自己的页就拒绝读取”的自校验能力。[E-08][E-09]

在传输完整性层面，PR `#39500`（Merged 2026-09-16）引入 `python/sglang/srt/disaggregation/checksum.py` 与 `adler32_checksum.cuh`。[E-08]

开启 `--disaggregation-enable-kv-checksum`（可与 `--kv-canary` 配合）后，系统利用 CUDA/JIT 核函数对 Prefill 到 Decode 的交接块执行端到端 Adler-32 校验，及时拦截传输截断或数据损坏。[E-08]

在读时隔离层面，Cloudflare 披露了一套更具根本性的“物理页所有权 Tag”方案：每次物理页被重新分配给某个请求时同步更新页级 Tag，Decode 执行 Attention 读取前核对页 Tag 与当前请求期望 Tag 是否一致，不匹配则直接阻断读取。[E-09]

这两项数据面机制解决的是正交的两类问题：Adler-32 校验和验证“跨节点发过来的数据没有在传输途中截断或损坏”，而页级所有权 Tag 验证“哪怕控制面撒谎宣称写入已完成、或者根本未触发传输，Decode 也不会把前序租户的残留页当成当前请求的上文”。[E-08][E-09]

Cloudflare 于 2026 年 8 月中旬在 GLM 5.2 上对该页级 Tag 原型进行了实测，**吞吐与尾延迟开销均低于 1%**。尽管该原型因早期稳定性及与特定 Attention 后端耦合而在上线前暂未开启，目前团队正与 SGLang 社区合作将其推进为跨全部 Attention 架构的通用能力。[E-09]

此外，鉴于人工排查异步 RDMA 状态机极易遗漏交错边界，Cloudflare 已启动基于形式化方法的协议安全性建模（借鉴 Topaz 与 Meerkat QuePaxa 的工程经验），专门用于验证 Mooncake RDMA KV 传输协议在异常与超时下的不变性。[E-09]

形式化建模的价值在于穷举并发交错路径：在单测和常规压测中，RDMA 超时、控制面中止与请求 ID 复用极少以固定顺序同时命中；而模型检验可以在状态空间层面提前暴露“在途写未排空即重分配”的协议漏洞，避免把线上集群当成状态机测试床。[E-07][E-09]

| 防御层位 | PR / 生产机制 | 合并时间与版本 | 阻断的故障类 | 性能/覆盖与复杂度代价 | 证据 |
| --- | --- | --- | --- | --- | --- |
| **配置与校验** | Prefill 池扩至 ~2.04M + 输出连贯性校验 | 2026-09-09 线上修复 | 1M 窗口超限触发占比最高的长文本路径 | 占用约 2× 上下文长度显存余量；仅防长度超限 | [E-02] |
| **运行中止血** | `#36988` `_retire_aborted_prefill_result` | 2026-09-06 (`v0.5.20`) | 已进入 Prefill 批处理的中止/Grammar 拒收继续传 KV | 拦截发生于批处理回收点，仍经历了前期队列入队 | [E-05] |
| **准入硬门禁** | `#38935` `is_unadmitted_reject` 双端队列拦截 | 2026-09-16 (`v0.5.21`) | 已拒请求带 1-token 占位进入 PD 握手与页分配 | 需精确排除 `is_retracted`/`holds_kv` 等 5 类抢占态 | [E-06] |
| **有界传输** | `#32758` 批量上限 + `#37077` 中止消息打标 | 2026-09-08 / 10-03 (`v0.5.20`/`v0.5.22`) | 超时后无界尾部 RDMA 写；ID 复用误消费陈旧确认 | 限制单批同步传输上限；增加消息 Tag 状态校验 | [E-07] |
| **延迟释放** | `#41023` 默认开启 + `#41404` 全失败覆盖 | 2026-09-24 / 09-28 (`v0.5.21`) | Decode 提前归还尚未排空在途 RDMA 写的物理页 | 短暂延后显存页复用回收周期 | [E-07] |
| **传输完整性** | `#39500` Adler-32 (`--disaggregation-enable-kv-checksum`) | 2026-09-16 | KV 传输截断或数据损坏 | 截至 2026-10-26 尚未覆盖 GLM 5.3 等全部架构 | [E-08] |
| **读前页 Tag** | 物理页重分配 Tag + Attention 读前校验（原型） | 2026-08 中旬原型 / 推进通用化 | 任何控制面遗漏导致的跨租户残留页读取 | GLM 5.2 实测 `<1%` 开销；早期与特定后端耦合 | [E-09] |

> **表 3**：SGLang `v0.5.20`–`v0.5.22` 与 Cloudflare 生产侧七项加固措施的层位、阻断边界与真实覆盖/性能代价。

---

## §5 失效边界、运维盲区与可迁移的工程判据

这套三层防线并非开箱即用的银弹。将其迁移至自建多租户 PD 推理集群时，仍需正视三项核心工程边界与验证盲区。[E-02][E-08][E-09]

首先，截至 2026 年 10 月 26 日，`--disaggregation-enable-kv-checksum` 仍未覆盖 GLM 5.3、GLM 5.3 Flash 与 DeepSeek V4 等全部架构；而 `<1%` 开销的页级所有权 Tag 尚在通用化落地阶段，生产安全仍高度依赖前两层的准入拦截与延迟释放。[E-06][E-07][E-08][E-09]

其次，仅校验 HTTP 200 与吞吐的压测等价于无效验证：冷池单次超限只会暴露乱码，唯有先用带独特标记的请求把 Decode 池“预热”为热池，再打入超限与中止组合流量，才能验出跨租户隔离是否成立。[E-01][E-02][E-04]

| 失效边界 / 判据维度 | 成立前提与验证要求 | 落地动作与架构门禁 | 证据 |
| --- | --- | --- | --- |
| **Checksum 与页 Tag 覆盖窗** | Adler-32 未覆盖全部模型；页级 Tag 尚在通用化 | 核对模型支持矩阵，短期强制依赖第一、二层控制面门禁 | [E-06][E-08][E-09] |
| **跨节点状态同步判据** | 调度器内部采用“延迟报错”或“占位排空”优化 | 在跨节点页预留前校验 `to_finish` 等全部隐式拒收态 | [E-03][E-06] |
| **物理页复用安全判据** | 高频显存池出于带宽考量不做释放全量清零 | 必须至少落实控制面 Deferred Release 或数据面读校验 | [E-07][E-09] |
| **热池边界防呆测试** | 仅测 HTTP 200 或空载冷池会漏掉 1-token 残留读 | 预热 Decode 热池后，验证超限与断连返回确定性错误码 | [E-01][E-02][E-04] |

> **表 4**：PD 分离集群失效边界与可迁移工程判据。

---

## 总结与重点回溯

Workers AI GLM-5.3 的 155 条跨请求 KV 暴露事件表明，单机局部优化不能直接跨节点外推：当 `1,048,576` 窗口遇上 `681,280` 池上限，`set_finish_with_abort` 的 1-token 占位穿透 `req.finished()`，演变为“写 `P0`、读 `P1..P7` 残留”的数据面泄露。[E-01][E-02][E-03]

根治跨节点裂脑，须把隔离拆解到三道正交边界：队列入口以 `is_unadmitted_reject` 阻断占位入队；RDMA 传输层以有界批、中止 Tag 与双端 Deferred Release 排空在途写；数据面以校验和与 `<1%` 开销的页级 Tag 守住读前最后一关。[E-06][E-07][E-08][E-09]

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| **单机占位语义跨节点失效** | 单机延迟报错安全；PD 分离下 `req.finished()` 漏判 `to_finish` 且 Decode 已有全长预留页 | §2.2 | 图 1、图 2 / E-03, E-04 |
| **热池复用放大为跨租户泄露** | 冷池仅输出乱码；生产热池不清零导致读出前序租户真实 Prompt 与生成片段 | §2.3 | 表 2 / E-01, E-03, E-04 |
| **准入入口拦截须保留抢占态** | 仅拦截 `is_unadmitted_reject`；必须放行 `is_retracted`、`holds_kv` 等 5 类抢占恢复态 | §3.3 | 图 3、表 3 / E-06 |
| **RDMA 异步排空依赖双端 Deferred Release** | 仅覆盖主动中止不够，须扩展至全部传输失败并限制同步批与打标中止消息 | §4.2 | 图 3、表 3 / E-07 |
| **数据面读校验覆盖与开销边界** | Checksum 尚未覆盖全部架构；GLM 5.2 页级 Tag 原型开销 `<1%` 但正推进通用化 | §4.3 / §5 | 图 2、表 3、表 4 / E-08, E-09 |

---

## 参考文献

- **[E-01][E-02][E-03][E-09]** Kevin Flansburg & Michelle Chen, Cloudflare Blog: *Cross-request KV cache exposure in the GLM-5.3 Workers AI model, and our remediation with SGLang* (2026-10-26), `https://blog.cloudflare.com/kv-cache-exposure-remediation/`
- **[E-04]** SGLang GitHub Issue `#30233`: *[Bug] PD disaggregation: aborted prefill requests (input too long) cause decode to generate garbage from incomplete KV cache* (Created 2026-07-06, Closed 2026-09-05), `https://github.com/sgl-project/sglang/issues/30233`
- **[E-05]** SGLang PR `#36988` (`febb360519875d95dfc25997a7e7d73ba1dc8377`, Merged 2026-09-06, `v0.5.20`): *[VLM] Retire aborted disaggregated prefill results*, `python/sglang/srt/disaggregation/prefill.py`
- **[E-06]** SGLang PR `#38935` (`3f8eb35eadfb29ad98d7900910f19fafcbac5ccb`, Merged 2026-09-16, `v0.5.21`): *[PD] Do not admit intake-rejected requests to a PD handoff*, `prefill.py:L400-L407`, `decode.py:L653-L659`, `utils.py:L1707-L1733`, `scheduler.py:L3201-L3223`
- **[E-07]** SGLang PR `#41023` (`cd1103700941a11901f12536a9a29bf1bd4417cd`, `v0.5.21`), `#41404` (`2a1c477648fe962627a1af091de54ca5e05859b4`, `v0.5.21`), `#32758` (`a6b542813ff46de8ba3856e0236f1af35f4fca54`, `v0.5.20`), `#37077` (`8293f9af543a6adb8ae4269926e53c4c46d1f585`, `v0.5.22`)
- **[E-08]** SGLang PR `#39500` (`1b78083b428a095d7b0599141b350ac7f09a2bf0`, Merged 2026-09-16): *[PD] Add optional KV transfer checksums*, `python/sglang/srt/disaggregation/checksum.py`, `adler32_checksum.cuh`

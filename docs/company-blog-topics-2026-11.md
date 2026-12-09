# 公司技术博客选题池（2026-11 检索批次）

> 检索日期：2026-11-14 ｜ 时间窗：2026-08-01 ~ 2026-11-14（主体为 10–11 月）
> 覆盖方向：跨方向混合（系统底层/数据库、LLM & Agent 工程、工程实践与工具链）
> 交付形式：可写选题 + 概要，附来源、日期、证据等级与查重结论

## 0. 使用说明

**来源构成**：官方工程博客归档页（GitHub、Cloudflare、Meta、Datadog、PingCAP）、一手事故与审计报告（Cloudflare、Jepsen）、会议论文（SOSP 2026、OSDI 2026）、arXiv cs.DB 最新条目、Hacker News 高热话题。

**证据等级**：

| 级别 | 含义 | 能否作为定性断言 |
| --- | --- | --- |
| A | 官方一手，含完整机制与数字（工程博客、事故报告、审计报告、论文原文） | 可以，但须带边界条件 |
| B | 会议演讲转述、校方/机构公告、有明确出处的二手报道 | 可写机制，数字须注明口径 |
| C | 聚合 digest、AI 生成摘要、SEO 站点 | **不可**，仅作线索，须回溯一手 |

**已剔除**：检索中出现的 devgadgets.io、dohost.us、grwebdevs.com、cloudrps.com 等疑似 AI 生成/SEO 内容农场，其中的「60% CPU 浪费在锁竞争」「12x ChatGPT 读取加速」等数字一律未采信。

**查重基准**：`content/posts/` 524 篇 + `docs/topic-backlog.md`。本仓库在 KV cache / 前缀路由 / PD 分离 / 上下文压缩 / LSM / Raft / eBPF 方向已高度饱和，下表「查重」列给出具体避让建议。

**选题口味**：优先反直觉结论、新的分类维度、对既有共识的实质升级、跨领域交叉；避开 CAP / FLP / 两将军 / 队列论 / 隔离级别这类教科书题。

---

## 一、S 级：建议先写（8 个）

### S1. 一致性不需要覆盖整个对象：从「换算法」到「缩小协调范围」

**方向**：分布式系统 / 存储架构
**核心问题**：一个系统的写入上限，到底由什么决定？

**概要**：不是共识算法快慢，而是「必须达成一致的那部分状态」有多大、被多频繁地争用。GitHub 2026-11 公开的 Project Rubicon 把 `thousands of writes/s` 的单仓库目标拆成两半：Git object 内容寻址且不可变，两个 writer 同时写不需要任何协商；真正需要排序的只有极小的 reference update，于是把 quorum 收窄到 per-reference CAS 日志（Ref-CAS），对象数据全部放进 Azure Blob Storage。同一周 Cloudflare 选了 QuePaxa 做全球控制面共识，理由也不是「比 Raft 快」，而是 Raft/Multi-Paxos 依赖「单一 leader 可达且延迟可预测」这个在广域网不成立的假设。

**新分类维度**：把「协调粒度 × 协调对象的可变性 × 网络同步性假设」做成一张横切分类表，用它重读仓库里已有的 Raft / 2PC / Git 文章。这是本仓库目前缺的那一层抽象。

**反直觉点**：GitHub 文中两个被否决的方案都「正确」，一个卡在单 blob 条件写串行（mid-hundreds writes/s），一个把写延迟换成了读延迟，而读比写多几个数量级 —— 失败原因不是正确性，是把协调边界划错了地方。

**查重**：已有 `consensus-01/03/05/07`、`raft-consensus-term-log-replication`、`raft-linearizable-read-leases`、`two-phase-commit-vs-saga-outbox`；均无「协调粒度」维度，无 Ref-CAS / QuePaxa。**可写**。

**证据（A）**：
- GitHub, *Inside GitHub's new Git storage architecture*, 2026-11-05, Karthik Raman & Brian Celenza — <https://github.blog/engineering/architecture-optimization/inside-githubs-new-git-storage-architecture/>（含被否决的两方案、Ref-CAS 事务与 LSN、compaction 分片、5,000 agents / 7,200 pushes/s 内部测试）
- Cloudflare, *Choosing QuePaxa, an unusual consensus algorithm*, 2026-11-11 — <https://blog.cloudflare.com/choosing-quepaxa/>

**证据边界**：7,200 pushes/s 是**内部测试**、架构处于 limited private preview，不能写成生产稳定值；QuePaxa 原论文为 2023 年，Meerkat 是实验性服务，Cloudflare 自己说「尚未像 Raft 一样久经考验，正在做形式化验证」。

---

### S2. 形式化规范会腐烂：把 TLA+ 从设计文档变成生产运行时监控

**方向**：可靠性工程 / 形式化方法
**核心问题**：规范写完、模型检查通过后，谁来保证一年后它还描述着真实的系统？

**概要**：Datadog 的 Husky 事件库有一份当时与生产一致的、形式化验证过的路由模型；后来一次 placement 逻辑变更让冲突 placement 得以持久化，潜伏约一年。它平时完全无害，只在「placement 数据丢失 → backfill 恢复」这个罕见组合下才会导致崩溃，常规测试根本构造不出来。FETCh 把 TLA+ 规范编译成 Rust 运行时监视器，消费生产遥测、检查每个 action 的前置条件，从而发现的是**规范与实现的漂移**，而不是等客户可见症状。规模：1,300+ pod、千万级 events/s，p90 约 2% CPU、<0.2% 内存；批量校验几天、数百万 placement 用 1 CPU / 几 GB 内存约 1 小时。

**反直觉点**：形式化方法通常被认为是「上线前」的事；这里最有价值的时刻恰恰是上线后的持续运行。另一个反直觉：最危险的 bug 是平时无害的，因此「监控没报警」不能作为正确性证据。

**查重**：`consensus-05-chaos-engineering-jepsen-linearizability` 讲 Jepsen 黑盒故障注入；backlog 中有 Batfish 网络配置形式化验证。均无「规范漂移 / 运行时监视器」主题。**可写**。

**证据（A）**：Datadog, *How we continuously validate formal specifications in production*, 2026-11-05, Nicolas Couvrat — <https://www.datadoghq.com/blog/engineering/continuous-formal-spec-validation/>

**证据边界**：作者自陈限制必须照写 —— FETCh 只支持 TLA+ 子集、只按当前状态检查前置条件、分布式系统需要额外插桩、生产规模下的全局状态校验仍难。别写成「形式化验证可以替代测试」。

---

### S3. 当「成熟度信号」可以被廉价伪造：Jepsen 审完 AI 写的数据库之后，可靠性还剩什么锚点

**方向**：可靠性工程 × AI 工程 / 方法论
**核心问题**：如果代码、文档、测试报告都能被极低成本地生成，我们靠什么判断一个系统是否可信？

**概要**：Jepsen 对 Orkes 的 ParticleDB（Rust、面向 AI agent 的多模数据库）测了 1.1.4 → 1.1.18.11.rc-22，报告 96 个问题，多数**单节点、单客户端、无故障注入**即可复现（`WHERE 4 = 5` 命中主键为 5 的行、字符串变整数、删掉的表重新出现）。官网宣称 "formally proven"，但合作期间拿不出 TLA+ 规范；文档编造依赖坐标、类名、默认用户名，甚至给报告作者编了个邮箱。真正值得写的是 §4.5 *LLM Tradeoffs*：LLM 工具反复声称 bug 已修而实际没有；新构建「没有 changelog 就凭空出现」；工程师无法解释绝大多数问题的成因与修复；报告原话 —— **「我们过去依赖的、标志着系统成熟的信号，现在更容易被伪造了」**。

**可提炼的新论点**：当产物的生成成本趋近于零，质量信号必须从「产物」（文档、声明、测试结果）迁移到「独立可复现的过程」。Jepsen 这次真正奏效的方法是 compare workload：约 2000 行生成式测试，同一批随机 SQL 同时打 ParticleDB 与 PostgreSQL，自动收缩出最小复现序列。

**反直觉点**：不是「AI 写的代码 bug 多」，而是「AI 让判断 bug 多不多的那些信号本身失效了」—— 这是认识论层面的变化，不是质量层面的抱怨。

**查重**：`consensus-05` 讲 Jepsen 方法论但无 LLM；`llm-security/` 系列是提示注入 / MCP 投毒 / guardrails；`ai-backend-07-agent-code-execution-sandbox` 是隔离。**均不重叠，可写**。

**证据（A）**：Kyle Kingsbury, *ParticleDB 1.1.4*, Jepsen, 2026-10-31 — <https://jepsen.io/analyses/particledb-1.1.4>（日期经 <https://jepsen.io/analyses/> 列表核实）

**证据边界（必写）**：审计由 Orkes 出资、遵循 Jepsen 伦理政策；交付的构建不支持复制，**结论只覆盖单节点**；1.1.19-rc.13 厂商声称已修复全部问题；Jepsen 建议「暂停进一步部署并迁移」是针对被测版本的判断，不能泛化成「AI 写的数据库都不行」。

---

### S4. 缓存复用把「性能优化」变成了「隔离边界」：一次跨租户 KV cache 泄露的完整归因

**方向**：AI Infra 安全 / 推理引擎
**核心问题**：为什么一个**被拒绝**的请求，会把别人的 prompt 读进自己的响应？

**概要**：Cloudflare Workers AI 上线 GLM-5.3 时配了 1,048,576-token context window，但 prefill GPU 的 KV pool 只能放 681,280 tokens，两者没有强制校验。超长请求被 SGLang scheduler 拒绝后走 `set_finish_with_abort`，prompt 被替换成 1-token placeholder；而 PD 分离模式的 admission queue 检查的是 `req.finished()` 而不是「是否被拒绝」，于是该请求作为 live 请求进入 handoff：decode 预留 8 个 KV page，prefill 只写了 P0，P1–P7 残留着前序用户遗留的 prompt 与部分生成内容，且 KV page 在请求间**不做清零**。结果是 HTTP 200（而非 400）、`prompt_tokens` 看着正常、回复连贯、还比应有的 8-page prefill 更快。

**新 mental model**：推理集群需要一个显式的「KV page 所有权协议」，类比 OS 页表与页清零。跳过清零是合理的性能优化，但它把隔离责任完全推给了引擎状态机 —— 于是**每一条错误路径都成了潜在的数据泄露路径**。

**反直觉点**：症状是「没有报错」和「响应更快」；事故不是提示注入，是错误路径与缓存生命周期的组合。这比「加个权限检查」深刻得多。

**查重**：`llm-01-kv-cache-paged-attention`、`llm-13-chunked-prefill-and-pd-disaggregation`、`ai-infrastructure/llm-kv-cache-memory-budget` 讲机制与容量；`ai-gateway-04-prefix-aware-routing` 讲路由。均无「缓存页租户隔离 / 错误路径安全」。**可写，且与已有文章形成互补**。

**证据（A）**：Cloudflare, *Cross-request KV cache exposure in the GLM-5.3 Workers AI model, and our remediation with SGLang*, 2026-10-26 — <https://blog.cloudflare.com/kv-cache-exposure-remediation/>（含完整 UTC 时间线、SGLang issue #30233、v0.5.20–0.5.22 修复、Mooncake/RDMA 传输加固、canary 验证）

**证据边界**：暴露期 2026-08-27 ~ 09-09；**共 155 条响应**受影响、全部来自 >681,280 token 的 prompt；仅 GLM-5.3 一个模型受影响；官方称未发现蓄意利用；修复后 prefill pool 约 2.04M tokens。数字按原文口径，不外推。

---

### S5. 冷启动的真身不是「加载权重」，是「重建一个已经跑热的引擎」

**方向**：AI Infra / 系统工程
**核心问题**：为什么把权重全部缓存住之后，重启依然要几十秒？

**概要**：把冷启动的工作拆成两类：**能存成文件的**（权重、编译后的 kernel）由缓存解决；**只存在于运行中的引擎里的**（CUDA graph、线程池、调度器状态、已 warm 的 allocator）只能靠保存引擎本身。SGLang 的 Weight Cache Daemon 让同节点重启的权重加载从数百秒降到亚秒级；warmctl 用 CRIU + cuda-checkpoint + cuInterpose 把整个进程树与 GPU 状态冻成 OCI 制品，Qwen3-8B 134s → 9.1s、DeepSeek-V4.1-Flash 1026s → 76s。vLLM 的 roadmap 还给出一条清晰的分层划界：engine 负责语义与就绪，capture 系统负责进程/容器，部署系统负责存储、分发与放置。

**反直觉点（最强的一句）**：恢复时间取决于**快照放在哪**（页缓存 9.1s / 本地 0.44 GiB/s 盘 63s / 网络卷约 21s），而不是模型有多大。冷启动优化的下限是存储带宽与快照分发，不是算力。另一个反直觉：CRIU 方案的代价是七个额外容器 capability、关掉 seccomp/AppArmor、把每个线程池钉成单线程才不 segfault。

**查重**：`k8s-ai-04-image-acceleration-nydus-dragonfly` 讲镜像分发；`ax-04-sub-second-suspend-resume-state-checkpointing` 讲 Agent Actor 的内存/磁盘快照（**部分重叠**，需在开篇明确区分「GPU 推理引擎」与「Agent 进程」）。仓库无 CRIU / cuda-checkpoint / GPU 快照文章。**可写，但必须做边界声明**。

**证据**：
- A：warmctl, *vLLM cold start: where the minutes go and how to cut them* — <https://warmctl.io/blog/vllm-cold-start>（含逐模型对照表、vLLM RFC #34303 / #48193、CRIU 工程代价）
- B/C 待核实：SGLang「~300s → <1s」「495s → 0.63s」目前只见于 digest 与转述，**引用前须回到 SGLang / LMSYS 原始 release notes 核对**。

**证据边界**：全部为厂商自测，环境、预热、重复次数未给全。按仓库合同，只能写「量级与假设」，**不得写成稳定分界线**。

---

### S6. 从「限制 agent 能调用什么」到「证明这条命令会做什么」：shell 副作用的事前语义分析

**方向**：AI Agent 安全 / 程序分析
**核心问题**：沙箱回答的是「能不能执行」，那谁来回答「执行之后世界会变成什么样」？

**概要**：SOSP 2026 最佳论文 *Ahead-of-Time Analysis of Shell Program Effects* 提出 SaSh，在执行前静态分析 shell 脚本的语义效果 —— 误删整个文件系统、未加引号的展开导致外部注入等，已在 PyTorch、Kubernetes、vLLM、P4 编译器中发现 100+ 个此前未知的 bug。同一作者 2026 年另一篇 OSDI 最佳论文 *Controlling Opaque-Component Effects with Semisolates and Try* 从运行时侧处理静态分析没覆盖到的效果。两篇明确指向同一背景：AI coding agent 越来越依赖 shell 与文件系统交互。

**新分类维度**：capability-based boundary（能做什么）vs effect-based boundary（会导致什么）。前者是权限/沙箱，后者是语义证明；二者不可互相替代。

**查重**：`ai-backend-07-agent-code-execution-sandbox`（gVisor / Firecracker / cgroups）、`coding-agent/` 系列、`llm-sec-01/02` 均属能力边界或注入防护，无「语义级效果分析」。**可写**。

**证据（B）**：UCLA CS, *…Paper Wins Best Paper Award at SOSP 2026* — <https://www.cs.ucla.edu/ucla-cs-professor-konstantinos-kallas-paper-wins-best-paper-award-at-sosp-2026>；SOSP 2026 于 2026-09-29 ~ 10-02 在布拉格举行。

**证据边界**：目前只有校方公告的摘要级信息，机制细节、实验方法、误报率须读论文原文后再写。别把「100+ bug」写成「证明 agent 安全」。

---

### S7. 分离式内存的新瓶颈不是搬数据，是「同步放大」

**方向**：系统 / 存储体系结构
**核心问题**：CXL/RDMA 把内存解耦之后，为什么收益会被吃回去？

**概要**：OSDI 2026 一批论文指向同一现象：热度追踪、驱逐协调、内存碎片整理这些原本节点内的元数据操作，跨节点后变成昂贵的同步，形成 *synchronization amplification*。FORGE 的答案是按相似性把缓存对象分组、做组级同步摊薄开销，并利用 FIFO 驱逐的可预测性把热度更新**延迟到即将驱逐时**才做，再卸载到 RDMA NIC 片上内存。Soul 更根本：论文主张「同步是缓存一致性在时间与空间上的推广」，于是把等待队列与变长 cache line 直接下沉到一致性协议层（GCP），让锁不再叠在一层冗余的 cache 间通信之上。

**反直觉点**：加了一层更快的硬件之后，瓶颈从**数据路径**转移到**元数据路径**；解法不是「让同步更快」，而是「减少必须同步的次数与时间窗口」。这与 S1 的「缩小协调范围」是同一条因果主线，可做成系列。

**查重**：`storage-04-nvme-over-fabrics-rdma-roce`、`mq-03-pulsar-storage-compute-disaggregation` 讲网络与存算分离，无 CXL 共享分离内存、无一致性协议层的同步原语。**可写**。

**证据（A/B）**：OSDI '26 论文集，2026-10-14 出版 —— FORGE（Art.52, pp.977–995）、Duhu（Art.49, pp.921–938，CXL 内存池 + Ray shuffle）、GCP/Soul（Art.40, pp.755–772）；中文说明见华中科技大学信息存储系统教育部重点实验室 — <https://storage.hust.edu.cn/info/1014/2028.htm>；汇总页 <https://papers.cool/venue/OSDI.2026>

**证据边界**：4.5× 吞吐、P50/P99 降低 4.0×/7.5×、命中率 1.14×、JCT 3.39×、1–2 个数量级等均为**论文受控实验**结果，非生产部署。写机制与量级，不写「生产可期」。

---

### S8. 计费系统正在变成控制平面：当支出上限是最后一道安全边界

**方向**：工程架构 / 计量系统 × 安全
**核心问题**：一个「最终算得准」的账单系统，为什么不能直接拿来「实时拦住」请求？

**概要**：Cloudflare 2026-11-13 上线 Spend Management，架构值得单独写一篇：两级近源计量聚合（分钟级 bucket → 5 分钟级合并）→ 按账户分区的 Usage Engine（本地状态 + 磁盘 WAL changelog，让用量与订阅信息在同一分区相遇，避免跨分区协调）→ Rating Engine（用量流与订阅流独立、乱序到达时挂 pending 而不是当作免费；对**累计**用量计价而非逐请求四舍五入）→ 策略评估。最关键的一笔：**Rating Engine 不在请求路径上**，cap 通过 Quicksilver 异步下发到全球节点，运行时用本地状态拒绝调用，请求永远不等待评级。

**反直觉点**：「通知」和「控制」是两种完全不同的系统。前者只要求最终准确，后者要在全球边缘用**最终一致的状态**做实时阻断 —— 于是正确性条件从「账算得准」变成「允许多久的超支窗口」。当凭证等价于一张开向别人机房的信用额度时，安全边界就从防火墙移到了支出上限。

**查重**：`ai-gateway-05-token-aware-rate-limiting`、`standalone/llm-token-economics`、`pi-agent/agent-engine-economics` 讲成本与限流，无 metering pipeline / rating engine / 策略下发架构。**可写**。

**证据（A）**：Cloudflare, *Introducing Spend Management*, 2026-11-13 — <https://blog.cloudflare.com/spend-management/>

**证据边界**：Beta，当前只覆盖 Workers 与 Durable Objects；限额触达后只暂停产生费用的调用（静态资源继续服务）；仪表盘近实时定义为 <10 分钟；账单周期从订阅日起算而非自然月。「被盗 API key 造成近百万美元账单」在检索中只见到 AI 生成的播客摘要（C 级），**未找到原始报告前不要写进正文**。

---

## 二、A 级：题材扎实，适合排第二批（10 个）

| # | 选题 | 概要（核心论点 / 反直觉点） | 主证据 | 查重 |
| --- | --- | --- | --- | --- |
| A1 | 什么时候「只重建一部分」是安全的？DNS 增量构建的可证明条件 | 正确性条件只有一句：targeted build 写入的每个 key 必须与 full build **逐字节相同**，证不出来就升级 full build；「planner 绝不把不确定性变成更少的工作」；事件先生成保守清单、执行前再按 fresh snapshot 重规划一次；合并只增加工作、purge 覆盖一切。7.7s→3.3s（median）、79→12 GiB（peak）、full builds −40% | Cloudflare *How we halved DNS build delay…* 2026-11-02(A) <https://blog.cloudflare.com/dns-targeted-zone-builds/> | 有 `dns-ttl`，无增量计算正确性 |
| A2 | 对象存储把 RUM 猜想的分母换了：读放大从「I/O 次数」变成「GET 次数 × 单价」 | LSM 的不可变文件天然适配对象存储，但 GET/PUT 每一次都计费、冷读 20–30ms vs 本地 NVMe ~150µs；ScyllaDB Logstor 用内存哈希索引 + 一次 I/O 换掉 LSM 多层查找，代价是更大 RAM 索引和写时整值追加。适合提出「RUM 在云上的新坐标系」 | P99 CONF 2026（10/21–22）五场演讲综述(B) <https://thenewstack.io/p99-conf-database-tradeoffs> | 有 `lsm-vs-btree-io-amplification`、`lsm-compaction-strategies`、`mini-lsm-write-amplification`，均为**单机磁盘**视角，此角度不撞 |
| A3 | 故障检测超时 vs hedging 超时：为什么 5ms 超时在 100ms 网络里不会冻住 QuePaxa | Raft 的超时是故障检测，必须大于网络延迟；QuePaxa 的 hedge timeout 只决定「要不要多放几个 proposer 进来」，与故障检测无关，因而是本地自定、可以多小有多小。配合随机优先级与 constructive interference，proposer 越多反而越容易收敛 | Cloudflare 2026-11-11(A)，同 S1；文中含 2020 年交换机部分故障导致 dashboard 慢 80×、持续 6 小时的动因 | 与 S1 **二选一**，避免自我重复 |
| A4 | 「多做一步反而更快」：内存墙下的算法复杂度重写 | hash-based GROUP BY 常常卡在内存延迟而非 CPU；radix partitioning 多做了一趟工作，却因减少 DRAM 流量与 cache miss 而更快。升级点：把「渐进复杂度」与「内存流量常数」并列为两个独立优化轴 | PivotLake *It's the memory latency, stupid*，HN 2026-11-01 222 分(B)；arXiv:2611.16149 *HyperPage* 2026-11-13(A，学习式页布局) | 需正面回应 HN 评论「DuckDB/ClickHouse 早有 radix partitioning，不算新」，否则会落进用户反感的教科书题 |
| A5 | 向量索引从「一次构建」变成「在线学习」 | 静态 HNSW 假设索引结构在构建期定死；2026-11 一批论文同时把工作负载自适应引入索引：REWEAVE 在线学习调 HNSW、HyperPage 为磁盘图向量索引学习页布局、dynamic graph indexing 处理标签过滤下的动态更新 | arXiv:2611.16060 / 2611.16149 / 2611.12539，2026-11-10~13(A) <https://arxiv.org/list/cs.DB/recent> | `vector-index-hnsw-ivf-pq` 讲静态索引结构与量化，无在线自适应，**可写** |
| A6 | 补丁分发的延迟才是真实暴露面 | CVE-2026-98432 是 Linux IPv4 TCP 握手的远程 UAF（自 4.4 起），上游 10 月中给出四行修复，但数周后 Ubuntu / RHEL 多个版本仍标记 vulnerable；HN 评论还纠正了「必须 MPTCP」的误读。核心不是漏洞原理，是「上游修好 ≠ 你的机器修好」这条供应链时间轴 | HN 2026-11-01 讨论(B) + 发行版公告(A，**须逐一核对**) | 有 `time-wait`、`tcp-bbr` 等协议文，无补丁分发 / 暴露窗口题。时效性事实必须标核对日期 |
| A7 | slopsquatting：幻觉的**稳定性**如何变成一份现成的攻击目标清单 | 攻击不需要猜，只要观察模型反复发明哪些包名并抢注；有研究称 43% 的幻觉包名在 10 次重复提示中每次都出现；`react-codeshift` 的引用扩散到 237 个仓库。延伸出 phantom squatting（幻觉域名）、HalluSquatting（幻觉 + 提示注入 → RCE） | RSA Conference 2026 博客(B) <https://www.rsaconference.com/library/blog/the-new-speed-of-cybercrime>；Xygeni 汇总(B) <https://xygeni.io/blog/slopsquatting-attack-prevention/> | `llm-sec-02-mcp-tool-poisoning` 讲工具投毒，无依赖供应链幻觉。**写前须回溯 UTSA/Virginia Tech 原始研究** |
| A8 | 「发更多 CSS 反而更快」：运行时生成 vs 构建时生成的成本转移 | GitHub 把 github.com 从 CSS-in-JS 全量迁出，标题本身反直觉。可抽象成一条通用判断：把工作从运行时移到构建时的收益，往往不来自「少传了字节」，而来自消除了运行时的样式注入、序列化与缓存失效路径 | GitHub *Improving site performance by shipping more CSS* 2026-09-25(A) <https://github.blog/engineering/> | 仓库前端性能几乎空白，但需确认读者是否覆盖 Web 方向 |
| A9 | 形式化方法的三次转向（系列主线） | 把 S2 扩成一组：① I3DP（SOSP 2026）用 LLM + IC3 在 TLA+ 状态上自动合成归纳不变式，29 个协议全部找到候选，含工业级 MongoLoglessDynamicRaft；② FETCh 把规范变成生产监视器；③ ParticleDB 显示「规范声明」本身可被伪造。主线：**形式化方法正从离线设计工具变成在线工程基础设施，而它的信任锚点同时被侵蚀** | I3DP, SOSP 2026, DOI 10.1145/3830418.3843876(A) <https://eprints.bbk.ac.uk/id/eprint/57859> + S2/S3 来源 | 与 S2、S3 有重叠，适合做**系列总纲**而非独立第三篇 |
| A10 | 调试跨过 PCIe 之后：异构调用栈的时间轴对齐 | Meta 扩展 LLDB 以调试横跨 CPU 与 GPU 的应用；同期开源 TLX 硬件原生 GPU 编译器。可写的核心问题是「当一次逻辑调用的执行单元分属两套时钟与两套内存模型，栈帧、断点与因果顺序如何统一」 | Meta *Extending LLDB to Debug Applications That Span CPUs and GPUs* 2026-11-09(A)、*TLX* 2026-11-10(A) <https://engineering.fb.com/> | `gpu-03-tensor-core-mma-wmma-ptx` 讲算力，无调试器 / 异构可观测性。偏 niche 但独特 |

---

## 三、B 级：线索池，需要补一手证据或换角度（10 个）

| # | 选题方向 | 一句话 | 来源与待办 |
| --- | --- | --- | --- |
| B1 | 无向量检索（vectorless / reasoning-based RAG） | 「RAG 不一定需要向量库」是好的反共识钩子 | 目前仅见于 AI digest(C)；须找 PageIndex 原始仓库/论文，否则不写 |
| B2 | 代理指标失效：自动化检查通过 ≠ 真的好 | 与 S3 的「成熟度信号伪造」同源，可并入而非独立成篇 | GitHub *Your alt text passes automated checks…* 2026-08-24(A) |
| B3 | 编译器中间层选择的工程权衡 | Gleam 不再生成 Erlang 源码、改输出 abstract forms，缩短构建并修好栈帧行号；明确否决直出 BEAM bytecode（跨 VM 版本维护成本） | HN 2026-10-06 177 分(B)；需回溯 Gleam release notes |
| B4 | 性能优化改变默认语义契约 | Polars 2.0 让 streaming + spill-to-disk 成为默认后，`LazyFrame.collect()` 的 join/group-by 不再保证行序 | HN 2026-10-06 215 分(B)；需回溯 Polars 2.0 官方发布说明 |
| B5 | 存算分离下的异步 I/O 与自适应线程 | DuckDB 2.0 默认开启 async S3 I/O、adaptive threading、稳定 C++ extension API | 2026-09 发布(B)；「19.4× S3 CSV 读取」为官方口径，须附测试条件 |
| B6 | 会话感知的缓存驱逐 | SGLang session-reference-aware Radix cache 让活跃 session 引用的前缀不被按纯 LRU 淘汰 | SGLang v0.5.17(B)；与 `ai-gateway-04` 部分重叠，须换到「驱逐策略」而非「路由」 |
| B7 | 学习式连接优化器选择 | Probe-Based Routing for Join Optimizer Selection：先探测再选优化器 | arXiv:2611.15263, 2026-11-13(A) |
| B8 | CDC 增量快照里的孤儿行 | 扩展 DBLog-based incremental snapshots 处理 orphan rows | arXiv:2611.10810, 2026-11-10(A)；`outbox-cdc-dual-write-atomicity` 讲双写原子性，角度不同 |
| B9 | 「现在收割、以后解密」下的密钥地理围栏 | 后量子 Geo Key Manager 与数据主权约束的组合 | Cloudflare 2026-10-23(A)；`tls`、`quic` 已覆盖传输层，无 PQC 密钥管理 |
| B10 | 服务器失去「用户可见性」之后 | Agent 代表大量用户行动，站点如何识别、允许与管理自动化流量；配套 personal agent 可见性/控制 | Cloudflare *Agents aren't humans (but they kinda are)* 2026-11-05(A)、*See the agents, set the terms* 2026-11-04(A) |

---

## 四、明确不建议写（与现有 524 篇直接撞车）

| 热点 | 撞车文章 |
| --- | --- |
| llm-d 1.0 / 前缀感知路由 / Gateway API Inference Extension | `ai-agent-gateway/ai-gateway-04-prefix-aware-routing-prompt-caching.md`、`kubernetes-internals/k8s-22-gateway-api-inference-extension-prefix-cache.md` |
| KV cache / PD 分离 / continuous batching / speculative decoding / chunked prefill | `llm-systems/llm-01/02/03/13`、`ai-backend-engineering/ai-backend-13`、`pi-agent/pi-advanced-05-kv-cache-deep` |
| 上下文压缩 / agent memory / MCP / evals / HNSW | `pi-agent/agent-engine-context`、`pi-tutorial-04-compaction-budget`、`dsh-05`、`ai-backend-11-agent-memory-systems-architecture`、`llm-07/09`、`ai-infrastructure/vector-index-hnsw-ivf-pq` |
| Prompt caching / token 成本 / 模型路由 | `ai-backend-05-prompt-caching-finops-engineering`、`standalone/llm-token-economics`、`ai-backend-15-llm-routing-and-fallback-cascade` |
| LSM compaction / WAL / MVCC / B+tree / 隔离级别 | `database-storage/` 整组 + `core-principles/mini-lsm-write-amplification` |
| Raft / 2PC / Redlock / Jepsen 方法论 / 法定人数 | `distributed-consensus/` 整组 + `interview-31-distributed-lock-redlock-fencing-token` |
| eBPF / XDP / 内核内存 / 持续 profiling | `ebpf/`、`kernel-ebpf/` 两组 |
| 镜像加速 / 推理自动扩缩 / GPU 虚拟化 / 拓扑感知调度 | `cloud-native-ai/k8s-ai-01/04/05/06` |

---

## 五、写作时的证据纪律（沿用本仓库合同）

1. **厂商自测数字只写量级与假设**。S5 的冷启动对照、A2 的 1.1M reads/s、A5/A7 的加速比都是受控环境结果，不写成分界线，不写「生产可期」。
2. **时效性事实标注核对日期 2026-11-14**：A6 的补丁状态、S8 的 Beta 范围、S1 的 private preview 状态都会变。
3. **事故/审计报告的边界条件与数字一起出现**：S3 的单节点 + 厂商出资 + 后续版本已声称修复；S4 的 155 条响应 + 单一模型 + 无蓄意利用证据。
4. **C 级来源一律不作为事实断言**，只能当线索；B1、A7、S5 的 SGLang 数字都还欠一次回溯。
5. **纯机制/推导类文章不需要跑实验**，但引用与推导正确性要求更高：S1、S2、S6、S7 都属于此类，写前须把一手原文读完，别靠摘要转述。
6. 性能数字若拿不到环境、输入、预热、重复次数、分母与单位，就删掉断言。

---

## 六、A 级一手来源清单（按日期倒序）

| 日期 | 标题 | 来源 | URL |
| --- | --- | --- | --- |
| 2026-11-13 | Introducing Spend Management | Cloudflare | <https://blog.cloudflare.com/spend-management/> |
| 2026-11-13 | Kitesurf is now open source | Cloudflare | <https://blog.cloudflare.com/kitesurf-open-source/> |
| 2026-11-11 | Choosing QuePaxa, an unusual consensus algorithm | Cloudflare | <https://blog.cloudflare.com/choosing-quepaxa/> |
| 2026-11-10 | How We Built TLX: A Hardware-Native GPU Compiler | Meta | <https://engineering.fb.com/2026/11/10/open-source/tlx-a-hardware-native-gpu-compiler-for-production-ml/> |
| 2026-11-09 | Extending LLDB to Debug Applications That Span CPUs and GPUs | Meta | <https://engineering.fb.com/2026/11/09/developer-tools/extending-lldb-to-debug-applications-that-span-cpus-and-gpus/> |
| 2026-11-05 | Inside GitHub's new Git storage architecture | GitHub | <https://github.blog/engineering/architecture-optimization/inside-githubs-new-git-storage-architecture/> |
| 2026-11-05 | How we continuously validate formal specifications in production | Datadog | <https://www.datadoghq.com/blog/engineering/continuous-formal-spec-validation/> |
| 2026-11-05 | Agents aren't humans (but they kinda are) | Cloudflare | <https://blog.cloudflare.com/trusted-agent-delegation/> |
| 2026-11-02 | How we halved DNS build delay and cut memory use by 85% | Cloudflare | <https://blog.cloudflare.com/dns-targeted-zone-builds/> |
| 2026-10-31 | ParticleDB 1.1.4 | Jepsen | <https://jepsen.io/analyses/particledb-1.1.4> |
| 2026-10-26 | Cross-request KV cache exposure in the GLM-5.3 Workers AI model | Cloudflare | <https://blog.cloudflare.com/kv-cache-exposure-remediation/> |
| 2026-10-23 | Origin Range Requests: Serving large files without range-request tuning | Cloudflare | <https://blog.cloudflare.com/origin-range-requests/> |
| 2026-10-21 | llm-d v1.0: State-of-the-art inference, ready for Day 2 | llm-d / IBM Research | <https://llm-d.ai/blog/llm-d-v1.0-state-of-the-art-inference-ready-for-day-2> / <https://research.ibm.com/blog/llmd-1-0-is-ready-for-production-inference-serving> |
| 2026-10-21~22 | P99 CONF 2026 存储引擎议题（SlateDB / ScyllaDB Logstor） | The New Stack 综述(B) | <https://thenewstack.io/p99-conf-database-tradeoffs> |
| 2026-10-14 | OSDI '26: FORGE / Duhu / Soul(GCP) | ACM DL | <https://papers.cool/venue/OSDI.2026> |
| 2026-10-14 | From 2,500 requests to 24: Rebuilding star history | GitHub | <https://github.blog/engineering/architecture-optimization/from-2500-requests-to-24-rebuilding-star-history-without-the-stargazers/> |
| 2026-10-06 | Building Git infrastructure for agent-scale development | GitHub | <https://github.blog/engineering/architecture-optimization/building-git-infrastructure-for-agent-scale-development/> |
| 2026-09-25 | Improving site performance by shipping more CSS | GitHub | <https://github.blog/engineering/architecture-optimization/improving-site-performance-by-shipping-more-css/> |
| 2026-09-29~10-02 | SOSP 2026 最佳论文（SaSh / I3DP 等） | UCLA / ACM | <https://www.cs.ucla.edu/ucla-cs-professor-konstantinos-kallas-paper-wins-best-paper-award-at-sosp-2026> |
| 2026-11-13 | arXiv cs.DB 最新 23 篇（HyperPage / REWEAVE / PaB-tree 等） | arXiv | <https://arxiv.org/list/cs.DB/recent> |

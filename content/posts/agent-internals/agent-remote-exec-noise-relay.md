---
title: "Coding Agent 远程执行通道与抗量子 Noise 中继原理解析"
description: "基于 openai/codex 真实源码，拆解远程执行通道的三大底层约束：抗量子 Noise Hybrid IK 建链前鉴权门禁、保护隐式 Nonce 的有界密文重排窗口，以及 60s Pong 看门狗与无重复事件恢复机制。"
publishedAt: "2026-12-07"
tags: ["AI Agent", "Codex", "Security", "Noise"]
draft: false
featured: true
series: "Agent 内核解剖"
---

# Coding Agent 远程执行通道与抗量子 Noise 中继原理解析

**TL;DR：** 将 `exec-server` 放到半可信中继之后，TLS 无法阻断中继窥探，TCP 假死也会拖垮长任务。`openai/codex` 用三道边界求解：`Noise_hybridIK` 在建链前完成 Registry 鉴权、`OrderedCiphertextFrames` 保护隐式接收 Nonce、`WebSocketPongWatchdog` 配合 `recover_events` 实现断线零重复续传。

## 前言

把 Coding Agent 的推理循环（Harness）留在用户端，而把高权限命令执行器（`exec-server`）放到远端沙箱或工作站时，两者之间往往隔着一层只负责转发字节流的 WebSocket 中继。

中继节点天然处于半可信位置：一旦控制面信任链仅停留在传输层 TLS，中继就能窥探命令输出甚至伪造权限审批；而移动网络或 NAT 环境下常见的 WebSocket 静默假死，又会把长耗时构建任务直接拖入失联状态。

> **核心命题卡**
> - **核心问题**：在半可信中继与不可靠长连接之上，远程执行通道如何同时守住端到端抗量子机密性、乱序下的密码学状态安全，以及断线重连后的输出零重复恢复？
> - **核心判断**：工程防线的本质是「密码学状态与传输层生命周期解耦」——握手阶段把 Registry 授权门禁塞进 `TransportState` 创建之前，传输阶段用有界重排窗口隔离开乱序与 Noise 隐式 Nonce，恢复阶段用客户端单调游标对齐服务端事件回放。
> - **适用边界**：面向跨越半可信中继的远程 Agent 执行通道；若 Harness 与执行器始终同机通过本地管道或受控内网直连，无需引入混合 KEM 握手与密文重排缓冲。
> - **跳读索引**：抗量子握手与建链前鉴权 → §1；有界重排窗口与隐式 Nonce 保护 → §2；Pong 看门狗与增量事件回放 → §3；工程权衡边界 → §4；总结反查 → §末。

---

## §1 为什么 `Noise_hybridIK` 要把 Registry 鉴权塞进建链之前

如果只把中继看作普通 TCP 管道，直接套用标准 TLS 看似最省事，但在远程 Agent 场景下会撞上两重漏洞：其一，TLS 终止在中继节点，中继能看到明文命令行与代码片段；其二，面对“先截获密文、待量子算力成熟后再解密（Harvest Now, Decrypt Later）”威胁，纯经典椭圆曲线密钥交换已不足以保护长期代码资产。

针对这两重风险，`codex-rs/exec-server/src/noise_channel.rs` 选用了 `Noise_hybridIK_X25519+MLKEM768_AESGCM_SHA256` 协议套件，并将域分隔符固定为 `PROLOGUE_DOMAIN = b"codex-exec-server-relay-noise/v1"`。

![图 1 · Noise Hybrid IK 握手与 Registry 预授权门禁时序图](/images/noise-hybrid-ik-handshake.svg)

> **图 1**：Harness 在发起前先钉住 `exec-server` 静态公钥，而 `exec-server` 在收到 Msg 1 后先向 Registry 鉴权，拒绝时直接返回 `REGISTRY_AUTH_REJECTED` 且双方均不创建 `TransportState`。

在 IK（Initiator knows Responder's static key）模式下，Harness 预先从 Registry 钉住 `exec-server` 的静态公钥，并在构造握手中用 `NoiseChannelPublicKey` 强制做三项校验：

- **显式套件绑定**：结构体标注 `#[serde(deny_unknown_fields)]`，且严格校验 `self.suite == NOISE_CHANNEL_SUITE`，阻断跨协议或降级套件的密钥复用。
- **双公钥长度门禁**：同时核验 X25519 公钥长度与 `MlKem768PublicKey::LENGTH`，防止畸形或截断的混合密钥进入密码学原语。
- **单流消费约束**：发起方状态机 `InitiatorHandshake` 在 `finish` 方法中按值消费自身（move semantics），从类型系统层面把一次握手死死绑定在单条中继流上。

最关键的设计转折发生在握手消息 1（Msg 1）之后、消息 2（Msg 2）之前。当 `exec-server` 解出 Msg 1 中的 Harness 静态公钥后，它**不会立刻生成对称传输态**，而是先向 Registry 发起授权查询。

```rust
// codex-rs/exec-server/src/noise_channel.rs 密钥解码与协议绑定不变量
pub const NOISE_CHANNEL_SUITE: &str = "Noise_hybridIK_X25519+MLKEM768_AESGCM_SHA256";

#[serde(deny_unknown_fields)]
pub struct NoiseChannelPublicKey {
    pub suite: String,
    pub x25519_public_key: String,
    pub mlkem768_public_key: String,
}

impl NoiseChannelPublicKey {
    pub fn decode(&self) {
        // 1. 强绑定唯一抗量子混合套件：校验 self.suite == NOISE_CHANNEL_SUITE，阻断跨协议密钥复用
        // 2. 校验解码后的 X25519 公钥长度，防止经典密钥截断或畸形输入
        // 3. 校验解码后的后量子公钥长度严格等于 MlKem768PublicKey::LENGTH
    }
}
```

如果 Registry 返回拒绝，服务端仅发送经认证的拒绝标识 `REGISTRY_AUTH_REJECTED = b"codex-registry-authentication-rejected/v1"`，双方均不创建 `TransportState<AesGcm, Sha256>`。这一步把未授权连接直接挡在对称密钥派生之前，避免服务端为非法会话分配任何传输态内存。

---

## §2 乱序到达的密文帧为何会摧毁 Noise 隐式 Nonce

建立 `TransportState<AesGcm, Sha256>` 之后，Noise 协议本身面临一个极易被忽略的传输约束：为了节省报文头开销，Noise 的发送与接收端各自维护一个**隐式递增的接收 Nonce**，并不在每帧密文里显式携带 Nonce 值。

一旦底层中继在并发转发或链路切换时造成密文帧乱序到达，甚至有重传旧帧混入，直接把帧喂给 `TransportState` 解密就会导致接收端隐式 Nonce 与密文错位。更糟的是，AES-GCM 解密失败后，Noise 状态机往往无法回退或必须立即作废。

![图 2 · OrderedCiphertextFrames 有界重排窗口保护 Noise 隐式 Nonce](/images/noise-ordered-ciphertext-window.svg)

> **图 2**：`OrderedCiphertextFrames` 位于中继输入与 `TransportState` 之间，通过有界窗口与 `checked_add(1)` 溢出保护，确保只有严格连续的密文帧才会触发隐式 Nonce 递增。

为守住这条边界，`codex-rs/exec-server/src/noise_relay/ordered_ciphertext.rs` 在密码学传输层前方横插了一道有界重排缓冲 `OrderedCiphertextFrames`。它的状态完全由三个字段构成：

- **`next_seq: u32`**：当前期待交付给 Noise 解密器的下一个连续帧序号。
- **`pending: BTreeMap<u32, Vec<u8>>`**：按序列号有序暂存的乱序未来帧。
- **`pending_bytes: usize`**：当前缓冲占用的总字节数，用于硬性防内存耗尽（OOM）。

当 `push(seq, payload)` 收到一帧密文时，必须依次通过四道不变量检查：

```rust
// codex-rs/exec-server/src/noise_relay/ordered_ciphertext.rs 核心不变量
pub const MAX_REORDER_DISTANCE: u32 = 64;
pub const MAX_PENDING_BYTES: usize = 1024 * 1024; // 1 MiB

pub struct OrderedCiphertextFrames {
    pub next_seq: u32,
    pub pending: std::collections::BTreeMap<u32, Vec<u8>>,
    pub pending_bytes: usize,
}

impl OrderedCiphertextFrames {
    pub fn push(&mut self, seq: u32, payload: Vec<u8>) -> Result<(), ExecServerError> {
        // 1. 重复或过期帧直接幂等丢弃，不报错也不推进游标
        if seq < self.next_seq || self.pending.contains_key(&seq) {
            return Ok(());
        }
        // 2. 限制最大超前跨度与总缓冲字节数，防恶意制造空洞撑爆内存
        if seq - self.next_seq > MAX_REORDER_DISTANCE {
            return Err(ExecServerError::Protocol(/* 超出最大重排距离 */));
        }
        if self.pending_bytes + payload.len() > MAX_PENDING_BYTES {
            return Err(ExecServerError::Protocol(/* 超出待重排缓冲上限 */));
        }
        // 3. 暂存乱序帧；仅当 seq == self.next_seq 时按序释放连续段
        Ok(())
    }

    fn advance(&mut self) -> Result<(), ExecServerError> {
        // 4. 绝不回绕 u32::MAX，在触及 Noise 隐式接收 Nonce 前以 ExecServerError::Protocol 失败
        self.next_seq = self
            .next_seq
            .checked_add(1)
            .ok_or_else(|| ExecServerError::Protocol(/* 序列号耗尽 */))?;
        Ok(())
    }
}
```

只要 `seq == next_seq`，重排器就会沿 `BTreeMap` 连续取出后续已就绪的帧，批量交付给 `TransportState` 并推进 `next_seq`。而一旦 `next_seq` 达到 `u32::MAX`，`checked_add(1)` 会立刻返回错误并终止会话，绝不允许序列号回绕引发隐式 Nonce 重用风险。

---

## §3 60 秒 Pong 看门狗与断线后的无重复事件回放

解决了端到端机密性与乱序问题，远程执行通道还要面对最日常的故障：笔记本合盖、Wi-Fi 切换或 NAT 映射过期导致的 WebSocket 半开连接。在这种“TCP 未发 FIN 但链路已黑洞”的状态下，Harness 会以为远端仍在静默编译而无限干等。

`codex-rs/exec-server/src/websocket_pong_watchdog.rs` 与 `client_recovery.rs` 把活性探测与会话恢复拆成两段衔接的状态机。

![图 3 · WebSocketPongWatchdog 超时熔断与 SessionState 增量事件恢复时序图](/images/exec-server-watchdog-recovery.svg)

> **图 3**：看门狗在 60s 内未收到 Pong 即以 `"pong_timeout"` 主动熔断，随后客户端在 50s 恢复预算内携带 `last_published_seq` 拉取 `ReadResponse` 并经 `OrderedSessionEvents` 去重回放。

在活性探测阶段，`WebSocketPongWatchdog` 维持极简的两个状态字段：`timeout: Duration`（生产环境常量 `WEBSOCKET_PONG_TIMEOUT = 60s`，测试环境 `cfg(test)` 下缩为 `100ms`）与 `deadline: Option<Instant>`。

- **首次发送立桩**：`ping_sent(now)` 通过 `self.deadline.get_or_insert(now + self.timeout)` 设下截止时间，连续发多个 Ping 不会把原有截止时间不断往后推迟。
- **收到即清零**：`received_pong()` 直接将 `deadline` 置为 `None`，并配合 `write_deadline(now)` 约束待写帧的阻塞上限。
- **超时即熔断**：一旦时钟跨过 `deadline`，看门狗立刻以 `WEBSOCKET_PONG_TIMEOUT_REASON = "pong_timeout"` 关闭半开连接，把控制权交给恢复循环。

连接断开后，远端 `exec-server` 里的子进程并没有被杀掉，输出仍在继续。客户端必须在预算窗口内完成重连与增量补齐，相关时序参数在源码中均有明确常量边界：

| 状态机参数 | 生产环境值 | `cfg(test)` 值 | 工程职责 |
| --- | --- | --- | --- |
| `WEBSOCKET_PONG_TIMEOUT` | `60s` | `100ms` | WebSocket 心跳活性超时熔断上限 |
| `SESSION_RECOVERY_TIMEOUT` | `50s` | `500ms` | 单次会话重连与恢复总时间预算 |
| `SESSION_REPLAY_RESERVE` | `5s` | `100ms` | 从恢复预算中切分给尾部事件回放的保底时间 |
| `SESSION_RECOVERY_RETRY_INTERVAL` | `100ms` | `未单独覆盖` | 会话恢复阶段的轮询重试间隔 |
| `REGISTRY_RECOVERY_INITIAL_RETRY_INTERVAL` | `500ms` | `未单独覆盖` | Registry 重连的初始退避间隔 |
| `REGISTRY_RECOVERY_MAX_RETRY_INTERVAL` | `5s` | `未单独覆盖` | Registry 重连的最大退避间隔 |

> **表 1**：`websocket_pong_watchdog.rs` 与 `client_recovery.rs` 中的超时与退避常量边界矩阵。

重连成功后的核心难题是**既不丢输出、也不重复打印同一行日志**。客户端通过 `SessionState::last_published_seq()` 取出本地已发布给上层的最后序号，并调用 `EXEC_READ_METHOD` 向服务端发起增量拉取。

服务端返回 `ReadResponse { chunks, next_seq, exited, exit_code, closed, failure, sandbox_denied }` 后，交由 `SessionState::recover_events` 对齐 `OrderedSessionEvents` 去重合并，确保进程退出码与输出流无缝收敛。

---

## §4 关键工程权衡与失效边界

每一道安全性与可靠性防线都有明确代价，源码中的常量取值直接标定了工程取舍边界：

| 权衡维度 | 源码边界取值 | 核心收益 | 代价与失效触发 |
| --- | --- | --- | --- |
| **有界重排窗口 vs 队头断链** | `MAX_REORDER_DISTANCE = 64`、`MAX_PENDING_BYTES = 1 MiB` | 封死恶意序号空洞导致的 OOM | 丢包跨度超 64 帧或积压超 1 MiB 时直接 Fail-Closed 断链 |
| **抗量子握手载荷 vs 建链延迟** | `Noise_hybridIK_X25519+MLKEM768_AESGCM_SHA256` | 防御先截获后解密并在建链前拦截未授权者 | 首包携带 ML-KEM-768 密文，握手载荷大于纯 X25519 |
| **看门狗超时 vs 恢复时间预算** | `WEBSOCKET_PONG_TIMEOUT = 60s`、`50s` 恢复 / `5s` 回放 | 容忍短时网络抖动并保底留出尾部对齐窗口 | 超过 50s 的长断网仍会向上层抛出恢复失败 |

> **表 2**：远程执行通道三大设计取舍的收益与失效边界对照。

---

## 总结与重点回溯

**远程 Coding Agent 执行通道的可靠密码学边界，在于绝不让不可靠的网络传输状态直接污染加密层与会话层状态机。**

从 `NoiseChannelPublicKey` 的建链前鉴权门禁，到 `OrderedCiphertextFrames` 挡在隐式 Nonce 前面的 64 帧 / 1 MiB 防线，再到 `WebSocketPongWatchdog` 触发后的 `recover_events` 增量去重回放，三层机制共同把“半可信中继 + 易断 WebSocket”收敛成一条可审计、可恢复的确定性执行管道。

| 核心工程判据 | 成立前提与失效边界 | 正文位置 | 支撑图表与源码锚点 |
| --- | --- | --- | --- |
| 建链前 Registry 授权门禁 | 依赖 Harness 预先钉住静态公钥；拒绝时双方零 `TransportState` 开销 | §1 | 图 1、`noise_channel.rs` |
| 有界密文重排保护隐式 Nonce | 仅容忍 ≤64 帧与 ≤1 MiB 乱序；超限或 `u32` 溢出立即 Fail-Closed 断链 | §2 | 图 2、`ordered_ciphertext.rs` |
| `checked_add(1)` 序列号防回绕 | 单条中继会话达到 `u32::MAX` 帧后强制终止重连换新流 | §2 | 图 2、`ordered_ciphertext.rs` |
| 60s Pong 看门狗防半开假死 | 容忍 60s 内抖动；超限以 `"pong_timeout"` 主动熔断触发恢复 | §3 | 图 3、表 1、`websocket_pong_watchdog.rs` |
| `50s` 恢复窗 + `5s` 回放保底对齐 | 依赖 `exec-server` 进程存活与 `OrderedSessionEvents` 去重；超 50s 失联失败 | §3、§4 | 图 3、表 1、`client_recovery.rs` |

---

## 参考资料

- **[E-01]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/exec-server/src/noise_channel.rs`（Hybrid IK 握手、`NoiseChannelPublicKey`、`InitiatorHandshake` 与 Registry 鉴权拒绝）。
- **[E-02]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/exec-server/src/noise_relay/ordered_ciphertext.rs`（`OrderedCiphertextFrames`、`MAX_REORDER_DISTANCE`、`MAX_PENDING_BYTES`、`checked_add(1)`）。
- **[E-03]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/exec-server/src/websocket_pong_watchdog.rs`（`WebSocketPongWatchdog`、`WEBSOCKET_PONG_TIMEOUT` 与 `write_deadline`）。
- **[E-04]** `openai/codex` @ `702e20e7f41fbea80d9619ebb2144e6a95b709b8`, `codex-rs/exec-server/src/client_recovery.rs`（恢复超时/回放预留常量、`EXEC_READ_METHOD`、`recover_events` 与 `OrderedSessionEvents`）。

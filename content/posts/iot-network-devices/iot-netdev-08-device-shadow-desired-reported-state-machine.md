---
title: "设备影子内核 Desired 与 Reported 双态异步对账 从版本向量到离线状态补偿"
description: "上层业务需要同步、确定的返回，底层硬件却处在异步、弱网甚至断网的现实中。设备影子用一份云端常驻的 JSON 镜像把两者解耦：写操作只更新 Desired 并立即返回，设备恢复后消费 Delta 并上报 Reported，版本号与乐观锁负责拦截乱序覆盖。本文拆解双态机、Delta 计算、OCC 契约与 Redis/JSONB 分层，并给出可运行的 Go 内核实现。"
publishedAt: "2026-07-11"
updatedAt: "2026-12-07"
draft: false
featured: false
series: "物联网与网络设备云平台架构实战"
tags:
  - "IoT Platform"
  - "Network Devices"
  - "Device Shadow"
  - "Digital Twin"
  - "State Machine"
  - "Optimistic Locking"
  - "MQTT"
  - "Backend Architecture"
---

# 设备影子内核 Desired 与 Reported 双态异步对账 从版本向量到离线状态补偿

**TL;DR：** 上层业务需要同步、确定的返回，底层硬件却处在异步、弱网甚至断网的现实中。设备影子用一份云端常驻的 JSON 镜像把两者解耦：写操作只更新 Desired 并立即返回，设备恢复后消费 Delta 并上报 Reported，版本号与乐观锁负责拦截乱序覆盖。本文拆解 Desired/Reported 双态机、Delta 计算、OCC 契约与 Redis/JSONB 分层，并给出可运行的 Go 内核实现。

## 前言

在传统 Web 应用里，数据库记录就是系统的最新真实状态。物联网平台没有这个前提：设备可能正在蜂窝网络的高丢包区间，可能处于省电休眠，也可能已经断电离线。

如果上层微服务直接向设备发起同步 RPC，调用线程会被超时拖住，连接池很快耗尽；更糟的是，设备离线期间错过的指令没有人补发，管理员却以为配置已经生效。设备影子的作用，是把这段不可靠的物理链路挡在业务读写路径之外。

> **核心命题卡**
> - **核心问题**：如何让业务侧对设备状态的读写保持同步确定，同时允许物理设备异步、断网、乱序地最终收敛？
> - **核心判断**：设备影子不是缓存，而是一份带版本契约的状态文档。Desired 与 Reported 分离只解决读写解耦；真正防止陈旧覆盖的是单调版本号与原子 CAS。
> - **适用边界**：适用于状态可表示为 JSON 树、允许最终一致的设备管理场景；强实时控制回路、不可幂等的硬件动作与需要强一致的计费路径不能只靠影子。
> - **跳读索引**：物理缝隙 → §1；双态机与 Delta → §2；OCC → §3；存储分层 → §4；Go 实现 → §5；陷阱与判据 → §6；证据边界 → §7。

---

## §1 物理现实与云端感知之间存在无法消除的时间缝隙

设备影子的第一性原理不是“缓存一份设备状态”，而是承认云端与硬件之间不存在同步调用可依赖的连续链路。业务请求的响应时间由云端决定，设备状态的收敛时间由物理网络决定，两者必须解耦。

| 架构维度 | 无设备影子（传统同步 RPC） | 引入设备影子（异步解耦） |
| :--- | :--- | :--- |
| **调用流程** | 管理员调用 HTTP 接口，云端阻塞并向内网设备发起 RPC | 管理员更新 `Desired`，云端立即返回并持久化新版本号 |
| **弱网或离线影响** | 请求在超时后返回 504，线程与连接长期被占用 | 云端照常响应，变更进入待下发队列 |
| **设备恢复行为** | 业务挂起，设备恢复后也无法得知未完成指令 | 设备重连后拉取 `Delta`，执行并上报 `Reported` |
| **状态一致性** | 现场配置与云端记录持续撕裂 | 云端比对消除 `Delta`，状态逐步收敛 |

> **表 1**：同步 RPC 把物理网络的不确定性直接传给业务线程；影子把这段不确定性收进异步状态文档。

### 1.1 时间维度把写操作变成期望态更新

引入设备影子后，上层业务的写操作被转化为对影子的期望态更新。哪怕目标交换机正处于断网或断电中，云端影子也能以内存级延迟响应业务请求并持久化。

物理设备重新连上网络后，网关把待处理的 Delta 下发给设备；设备执行完毕再上报 Reported，影子完成闭环。业务侧看到的是“请求已受理”，而不是“硬件已生效”，这两件事必须在 API 语义上明确区分。

### 1.2 空间维度把高频读留在云端

上层监控看板或告警规则如果频繁调用设备接口获取运行参数，会把嵌入式 CPU 的有限算力消耗在响应查询上。设备只需按固定周期把温度、端口速率、光功率等状态更新到影子的 Reported 节点，上层高频读全部命中云端存储。

这层缓存的价值不只是降低延迟，更重要的是把“读”从物理设备上剥离。设备只负责上报真实状态，不负责承受任意数量的业务查询。

---

## §2 Desired 与 Reported 双态机把物理不确定性封进状态文档

设备影子最核心的数学结构是一份遵循 RFC 7396 JSON Merge Patch 规范的结构化文档。`desired` 记录云端希望设备达到的状态，`reported` 记录设备实际生效的状态，`metadata` 保存每个字段的最后更新时间。

```json
{
  "state": {
    "desired": {
      "vlan": 200,
      "poe_enabled": true
    },
    "reported": {
      "vlan": 100,
      "poe_enabled": true
    }
  },
  "metadata": {
    "desired": {
      "vlan": { "timestamp": 1783688100 },
      "poe_enabled": { "timestamp": 1783680000 }
    },
    "reported": {
      "vlan": { "timestamp": 1783670000 },
      "poe_enabled": { "timestamp": 1783680000 }
    }
  },
  "version": 42,
  "timestamp": 1783688100
}
```

### 2.1 四象限状态机描述每个叶子节点的当前位置

在任意时间切片下，影子内部的每个叶子节点都落在四种状态之一：期望与汇报一致、增量下发中、现场带外漂移、版本冲突或执行失败。状态机的价值在于把“设备现在到底怎么样了”变成一个可查询、可审计的确定状态，而不是依赖运维人员猜测。

![设备影子（Device Shadow）异步双态流转四象限状态机](../../../public/images/iot-device-shadow-quadrant-state-machine.svg)

> **图 1**：Desired 与 Reported 的差异沿四个象限流转，版本号与 Delta 计算贯穿其中，离线期间未消费的 Delta 会在重连后继续追赶。

四象限不是四个互斥的数据库状态，而是同一份影子文档在不同字段上的投影。一个设备可能同时存在“VLAN 已同步”与“PoE 仍待下发”两个叶子状态，因此对账必须按路径逐字段判断，不能给整台设备打一个粗粒度标签。

### 2.2 Delta 只包含尚未被 Reported 覆盖的期望叶子

云端不会把整个影子文档下发给设备，否则会浪费移动网络流量，也会让设备重复处理未变化的字段。Delta 的严格定义是：遍历 `desired` 树，凡是在 `reported` 中不存在、或者值不相等的节点，构成 Delta 树。

在下图的示例中，`desired.vlan` 为 200，而 `reported.vlan` 为 100，因此 Delta 只包含 `vlan`；`poe_enabled` 双方均为 `true`，被自动过滤。

```json
{
  "state": {
    "vlan": 200
  },
  "version": 42
}
```

Delta 计算必须递归到叶子。若双方在同一路径上都是嵌套对象，应继续下钻；只有当某个叶子在 `reported` 中缺失或值不同时，才把它放进 Delta。这样设备收到的永远是最小变更集，而不是一整棵状态树。

---

## §3 单调版本号与 OCC 把慢网络乱序挡在状态机之外

分布式异步环境中最致命的隐患，是慢网络与网络乱序导致的“时光倒流”。没有版本控制时，一个延迟到达的旧请求可以覆盖一个已经生效的新请求，也就是常说的 ABA 覆写。

| 时刻 | 事件 | 影子中的期望态 |
| :--- | :--- | :--- |
| $T_1$ | 管理员 A 下发 `poe: false`，请求在弱网中延迟 | 尚未到达云端 |
| $T_2$ | 管理员 B 下发 `poe: true`，请求快速到达并生效 | `poe: true` |
| $T_3$ | 影子当前正确记录为 `poe: true` | `poe: true` |
| $T_4$ | 延迟的请求 A 到达；若无版本校验，将覆盖 B 的结果 | 被错误写回 `poe: false` |

> **表 2**：旧请求并不“旧”在内容，而旧在它所基于的版本；没有版本校验，到达顺序就会变成事实上的写入顺序。

### 3.1 乐观并发控制把版本匹配变成写入前置条件

设备影子引入严格的单调递增版本号：

1. **全局单调递增**：每次对 `desired` 或 `reported` 的成功写操作，版本号严格递增 $Version \leftarrow Version + 1$；
2. **条件更新校验**：调用方发起更新时携带其读取到的当前版本号，云端执行原子 CAS；
3. **拒绝与重试**：若版本不匹配，云端返回 409 Conflict 或 MQTT `$shadow/update/rejected`，调用方重新读取最新影子后重试；
4. **设备端单调性**：设备维护自身消费过的最高 `accepted_version`，任何版本号不大于它的 Delta 都视为重放报文并丢弃。

```mermaid
flowchart LR
    R["写请求携带 expectedVersion"] --> C{"version 与 expected 相等"}
    C -- 是 --> W["原子合并并 version 加一"]
    C -- 否 --> X["返回 409 或 update/rejected"]
    W --> D["重新计算 Delta 下发设备"]
    X --> R2["调用方重读最新影子后重试"]
    R2 --> R
```

> **图 2**：OCC 把“版本是否匹配”放在写入之前，匹配失败不产生任何副作用，调用方只能重读后重试。

CAS 的关键不是“加锁”，而是“比较与交换在同一个原子操作内完成”。如果先读版本、再判断、再写入，判断与写入之间仍然存在窗口，版本号就退化成普通字段，无法阻止并发覆盖。

---

## §4 Redis 热层与 JSONB 冷层把高频读写留在内存

大型工业网管平台的影子系统通常同时承受两类流量：设备高频状态上报，以及控制台与监控规则的高频读取。两者都落在同一份状态文档上，但访问模式不同。

| 架构层级 | 选用技术与组件 | 核心存储介质与算法 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **接入层** | Go 加 WebSocket/MQTT 网关 | 路由鉴权、请求解包、版本号初检 | 维持大量并发长连接与协议转换 |
| **热数据层** | Redis Cluster | `Hash` 结构加 Lua 脚本原子执行 CAS 与 JSON 合并 | 高频状态上报与实时读取，延迟在内存访问量级 |
| **异步消息管道** | Apache Kafka | Topic `shadow-changelog`，按 `device_id` 哈希分区保序 | 削峰填谷，解耦读写热路径与归档慢路径 |
| **冷数据层** | PostgreSQL JSONB | `shadows` 表加 GIN 表达式倒排索引 | 按任意 JSON 字段组合做复杂报表与离线稽核 |

> **表 3**：热层承担原子写与实时读，冷层承担可检索的持久归档；两层之间通过按设备分区保序的变更日志衔接。

把 CAS 放进 Redis Lua 脚本，是为了让“读当前版本、比较、合并、递增”在一个原子脚本内完成，避免应用侧多次往返造成竞态。冷层不参与在线裁决，只负责可追溯的最终快照，否则复杂索引会成为写热路径的瓶颈。

---

## §5 Go 与 Redis 实现把 OCC 与 Delta 固化成代码

下面的实现用内存存储模拟 Redis 的原子更新语义，保留 OCC 版本校验、RFC 7396 合并补丁与 Delta 计算三条核心链路。生产环境应把临界区替换为 Redis Lua 脚本或等价的事务原语。

```go
// File: shadow-engine/main.go
package main

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"sync"
	"time"
)

// ShadowDocument 设备影子物理文档
type ShadowDocument struct {
	State     ShadowState    `json:"state"`
	Metadata  ShadowMetadata `json:"metadata"`
	Version   int64          `json:"version"`
	Timestamp int64          `json:"timestamp"`
}

type ShadowState struct {
	Desired  map[string]any `json:"desired,omitempty"`
	Reported map[string]any `json:"reported,omitempty"`
	Delta    map[string]any `json:"delta,omitempty"`
}

type ShadowMetadata struct {
	Desired  map[string]int64 `json:"desired,omitempty"`
	Reported map[string]int64 `json:"reported,omitempty"`
}

// UpdateShadowRequest 业务或设备发起的影子更新包
type UpdateShadowRequest struct {
	ClientToken     string         `json:"clientToken"`
	State           ShadowStateReq `json:"state"`
	ExpectedVersion *int64         `json:"expectedVersion,omitempty"` // 乐观锁版本匹配
}

type ShadowStateReq struct {
	Desired  map[string]any `json:"desired,omitempty"`
	Reported map[string]any `json:"reported,omitempty"`
}

// ShadowCoreEngine 设备影子内存管理内核 (生产环境底层使用 Redis + Lua)
type ShadowCoreEngine struct {
	mu      sync.RWMutex
	storage map[string]*ShadowDocument
}

func NewShadowCoreEngine() *ShadowCoreEngine {
	return &ShadowCoreEngine{
		storage: make(map[string]*ShadowDocument),
	}
}

// GetShadow 获取当前设备影子全量文档并计算实时 Delta
func (e *ShadowCoreEngine) GetShadow(deviceID string) (*ShadowDocument, error) {
	e.mu.RLock()
	doc, exists := e.storage[deviceID]
	e.mu.RUnlock()

	if !exists {
		return nil, fmt.Errorf("device shadow not found: %s", deviceID)
	}

	// 深拷贝避免外部污染
	copied := deepCopyDoc(doc)
	copied.State.Delta = calculateDelta(copied.State.Desired, copied.State.Reported)
	return copied, nil
}

// UpdateShadow 原子更新影子 (模拟 Redis Lua 脚本原子事务)
func (e *ShadowCoreEngine) UpdateShadow(ctx context.Context, deviceID string, req UpdateShadowRequest) (*ShadowDocument, map[string]any, error) {
	// 不变量：版本校验与写入必须在同一临界区内完成，否则两者之间会出现并发窗口
	e.mu.Lock()
	defer e.mu.Unlock()

	currDoc, exists := e.storage[deviceID]
	if !exists {
		// 初始化新设备影子
		currDoc = &ShadowDocument{
			State: ShadowState{
				Desired:  make(map[string]any),
				Reported: make(map[string]any),
			},
			Metadata: ShadowMetadata{
				Desired:  make(map[string]int64),
				Reported: make(map[string]int64),
			},
			Version: 0,
		}
		e.storage[deviceID] = currDoc
	}

	// 1. 乐观锁并发校验
	// 不变量：携带 expectedVersion 时必须严格相等，过期请求不得产生任何副作用
	if req.ExpectedVersion != nil {
		if currDoc.Version != *req.ExpectedVersion {
			return nil, nil, fmt.Errorf("version conflict! current version is %d, expected %d",
				currDoc.Version, *req.ExpectedVersion)
		}
	}

	now := time.Now().Unix()

	// 2. 合并 Desired 节点 (RFC 7396 Merge Patch: 遇 null 则删除)
	if req.State.Desired != nil {
		mergePatchMap(currDoc.State.Desired, req.State.Desired, currDoc.Metadata.Desired, now)
	}

	// 3. 合并 Reported 节点
	if req.State.Reported != nil {
		mergePatchMap(currDoc.State.Reported, req.State.Reported, currDoc.Metadata.Reported, now)
	}

	// 4. 单调递增版本号
	// 不变量：任何成功写操作只允许单调加一，绝不回退或复用旧版本
	currDoc.Version++
	currDoc.Timestamp = now

	// 5. 动态计算增量 Delta
	delta := calculateDelta(currDoc.State.Desired, currDoc.State.Reported)

	// 返回最新影子与需要下发给物理硬件的 Delta
	respDoc := deepCopyDoc(currDoc)
	respDoc.State.Delta = delta
	return respDoc, delta, nil
}

// mergePatchMap 递归合并 JSON 树，遇到值为 nil (JSON null) 则物理删除字段
func mergePatchMap(target, patch map[string]any, metadata map[string]int64, ts int64) {
	for k, v := range patch {
		// 不变量：JSON null 表示显式删除，不能作为普通值写入目标树
		if v == nil {
			delete(target, k)
			delete(metadata, k)
			continue
		}

		if subPatch, isSubPatch := v.(map[string]any); isSubPatch {
			if subTarget, isSubTarget := target[k].(map[string]any); isSubTarget {
				mergePatchMap(subTarget, subPatch, metadata, ts)
				continue
			}
		}

		target[k] = v
		metadata[k] = ts
	}
}

// calculateDelta 对比 desired 与 reported，返回差异树
func calculateDelta(desired, reported map[string]any) map[string]any {
	delta := make(map[string]any)
	for k, desVal := range desired {
		repVal, exist := reported[k]
		if !exist {
			// reported 完全不存在该节点，属于新变更
			delta[k] = desVal
			continue
		}

		// 如果双方都是嵌套 Map，递归求差集
		if desMap, isDesMap := desVal.(map[string]any); isDesMap {
			if repMap, isRepMap := repVal.(map[string]any); isRepMap {
				subDelta := calculateDelta(desMap, repMap)
				if len(subDelta) > 0 {
					delta[k] = subDelta
				}
				continue
			}
		}

		// 标量对比
		if !reflect.DeepEqual(desVal, repVal) {
			delta[k] = desVal
		}
	}
	// 不变量：只有 desired 偏离 reported 的叶子才进入 Delta，避免下发多余状态
	return delta
}

func deepCopyDoc(src *ShadowDocument) *ShadowDocument {
	b, _ := json.Marshal(src)
	var dst ShadowDocument
	_ = json.Unmarshal(b, &dst)
	return &dst
}

func main() {
	engine := NewShadowCoreEngine()
	ctx := context.Background()
	deviceID := "EDGE-ROUTER-9901"

	fmt.Println("=== 步骤 1: 物理设备出厂首次上线，上报当前实际硬件状态 ===")
	_, _, _ = engine.UpdateShadow(ctx, deviceID, UpdateShadowRequest{
		ClientToken: "token-1",
		State: ShadowStateReq{
			Reported: map[string]any{
				"vlan":        10,
				"poe_enabled": true,
				"power_mode":  "normal",
			},
		},
	})
	doc1, _ := engine.GetShadow(deviceID)
	fmt.Printf("[初始状态] Version: %d | Desired: %v | Reported: %v | Delta: %v\n\n",
		doc1.Version, doc1.State.Desired, doc1.State.Reported, doc1.State.Delta)

	fmt.Println("=== 步骤 2: 云端管理员发起变更：调整 VLAN 为 20，下发 PoE 供电为 false ===")
	v1 := int64(1)
	doc2, delta2, err := engine.UpdateShadow(ctx, deviceID, UpdateShadowRequest{
		ClientToken:     "token-2",
		ExpectedVersion: &v1, // 带上当前版本号 1
		State: ShadowStateReq{
			Desired: map[string]any{
				"vlan":        20,
				"poe_enabled": false,
			},
		},
	})
	if err != nil {
		panic(err)
	}
	fmt.Printf("[期望更新成功] Version: %d | 捕获到需要推给物理设备的 Delta 增量: %v\n\n", doc2.Version, delta2)

	fmt.Println("=== 步骤 3: 并发冲突测试，另一个微服务带着过期的版本号 (v1) 试图修改 ===")
	_, _, err = engine.UpdateShadow(ctx, deviceID, UpdateShadowRequest{
		ClientToken:     "token-conflict",
		ExpectedVersion: &v1, // 此时影子早已升为 2，传入 1 必然被拦截
		State: ShadowStateReq{
			Desired: map[string]any{"power_mode": "eco"},
		},
	})
	fmt.Printf("[乐观锁拦截测试] 返回错误: %v (成功阻断并发脏写)\n\n", err)

	fmt.Println("=== 步骤 4: 物理设备消费完 Delta 并在硬件上配置成功，上报新的 Reported 状态 ===")
	doc4, delta4, _ := engine.UpdateShadow(ctx, deviceID, UpdateShadowRequest{
		ClientToken: "token-device-ack",
		State: ShadowStateReq{
			Reported: map[string]any{
				"vlan":        20,
				"poe_enabled": false,
			},
		},
	})
	fmt.Printf("[最终收敛稳态] Version: %d | Desired: %v | Reported: %v | Delta: %v (已完全消除)\n",
		doc4.Version, doc4.State.Desired, doc4.State.Reported, delta4)
}
```

这段代码里有两个容易被忽略的边界。第一，`ExpectedVersion` 为空时允许无条件写入，适合设备上报，但业务写接口应强制要求版本号。第二，设备上报 `Reported` 也会推进版本号，因此云端与设备必须约定好哪些写入计入版本，否则版本向量会出现双方理解不一致。

---

## §6 三个隐蔽陷阱决定影子系统能否长期稳定

设备影子的线上故障往往不是“状态机画错了”，而是字段语义、类型归一化或重试边界没有被约束住。

### 6.1 JSON null 的显式删除语义

在 RFC 7396 中，`{"desired": {"vlan": null}}` 的语义是把 `vlan` 从配置树中删除。很多实现把上层语言未赋值的字段直接序列化为 `null`，结果一次普通更新就清空了设备的网络配置节点。

解法是在进入影子网关前增加安全反序列化校验，禁止把“未赋值”与“显式删除”混为一谈；删除操作应由明确的指令触发，而不是依赖语言默认值。

### 6.2 Delta 广播风暴

设备收到 Delta 后，如果原样把收到的内容通过 `update/reported` 上报，而设备又把整型 `20` 格式化成了字符串 `"20"`，云端会认为 `20 != "20"`，再次生成 Delta 下发，设备再次上报。这个循环会在消息队列中形成持续放大的流量。

解法有两条：一是在 Diff 前做严格的类型归一化与 Schema 校验；二是限制设备端在单位时间内对同一键的更新频率，并对重复 Delta 做幂等抑制。

### 6.3 生产上线前的判据

| 检查项 | 验证标准与合格判据 | 严重级别 |
| :--- | :--- | :--- |
| **乐观锁版本递增** | 任何成功写操作版本号严格加一，携带过期版本号的写请求必须返回 409 Conflict | 致命 (P0) |
| **Delta 差分计算** | 当 Desired 与 Reported 字段完全相等时，生成的 Delta 为空对象 | 致命 (P0) |
| **单机写吞吐量** | 在目标规格与压测条件下满足标称吞吐，数值以可复现报告为准 | 严重 (P1) |
| **离线补偿能力** | 模拟设备长时间离线，重连后能在可接受窗口内收到排队的最新 Delta | 致命 (P0) |
| **Null 删除安全沙箱** | 非特权管理 API 禁止传入 `null` 值删除根节点配置 | 严重 (P1) |

> **表 4**：上线判据应围绕版本单调性、Delta 正确性与删除语义，而不是单一吞吐数字。

---

## §7 吞吐与延迟必须回到可复现的测量边界

设备影子的性能叙事很容易变成一组精确数字：单机多少 QPS、读延迟多少毫秒、带宽压缩多少。但这些数字依赖硬件规格、序列化方式、Lua 脚本复杂度、网络条件与统计分位。脱离上下文的数字不能直接用于容量规划。

| 观测维度 | 传统关系型数据库方案 | 双层内存影子方案 | 机理 |
| :--- | :--- | :--- | :--- |
| **写入路径** | 行锁竞争与事务提交 | Redis 原子脚本或等价 CAS | 热路径避免磁盘与行锁 |
| **读取延迟** | 受磁盘与索引影响 | 内存访问量级 | 高频读不触碰物理设备 |
| **并发冲突控制** | 依赖数据库隔离级别 | 版本号比较与原子交换 | 过期请求在写入前被拒绝 |
| **增量下发** | 往往下发全量状态树 | 只下发 Delta 叶子 | 差异计算压缩传输内容 |
| **内存占用** | 主要落在磁盘 | 常驻内存，需容量规划 | 以内存换读取延迟 |
| **乱序重放** | 需要额外幂等层 | 设备端版本单调性直接拦截 | 旧版本 Delta 被丢弃 |

> **表 5**：这里只给机制层面的方向性判断；具体 QPS、P99 延迟与内存占用应在目标规格上压测并记录统计口径。

容量规划应同时考虑影子文档的平均大小、字段基数、设备在线率与突发上报比例。只按“设备数乘以单文档大小”估算内存，通常会低估嵌套对象、元数据与索引带来的开销。

---

## 总结与重点回溯

设备影子的本质，是在物理设备与业务系统之间放一份带版本契约的状态文档。Desired 负责表达意图，Reported 负责记录事实，Delta 负责把两者之间的差距变成可下发的最小工作集。

版本号不是装饰字段，而是把“谁先谁后”从网络到达顺序中剥离出来的因果凭证。没有它，影子只是一个会被慢请求反复覆盖的缓存；有了它，影子才能支撑离线补偿、乱序丢弃与多端并发写入。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 来源 |
| :--- | :--- | :--- | :--- |
| 影子解耦的是物理链路而非业务语义 | 业务必须区分“已受理”与“已生效” | §1 | 表 1 |
| Desired 与 Reported 必须按路径逐字段对账 | 整机级状态标签会掩盖局部漂移 | §2.1 | 图 1 |
| Delta 只包含尚未被 Reported 覆盖的叶子 | 需要递归比较并处理类型差异 | §2.2 | 图 1 |
| 版本号必须单调递增并参与写入前置校验 | 先读后写而不原子比较会留下并发窗口 | §3.1 | 图 2、表 2 |
| 设备端必须丢弃不高于 accepted_version 的 Delta | 否则重放报文会造成状态回退 | §3.1 | 图 2 |
| 热层承担原子写，冷层承担可检索归档 | 冷层复杂索引不应进入写热路径 | §4 | 表 3 |
| JSON null 必须与未赋值严格区分 | 否则一次普通更新可能清空配置节点 | §6.1 | 表 4 |
| 类型归一化与节流可阻断 Delta 广播风暴 | 设备上报类型漂移时必须先归一化 | §6.2 | 表 4 |
| 吞吐与延迟数字必须带测量上下文 | 缺少规格、脚本与分位的数据不构成容量结论 | §7 | 表 5 |

> **表 6**：全文判据回溯索引，按“结论、成立前提、正文位置、支撑证据”四列组织。

---

## 参考资料

1. **AWS IoT Core Developer Guide - Device Shadow Service**：https://docs.aws.amazon.com/iot/latest/developerguide/iot-device-shadows.html
2. **Microsoft Azure IoT Hub - Understand and use device twins**：https://learn.microsoft.com/en-us/azure/iot-hub/iot-hub-devguide-device-twins
3. **RFC 7396 - JSON Merge Patch**：https://datatracker.ietf.org/doc/html/rfc7396
4. **RFC 6902 - JavaScript Object Notation (JSON) Patch**：https://datatracker.ietf.org/doc/html/rfc6902
5. **Martin Fowler - Optimistic Offline Lock**：https://martinfowler.com/eaaCatalog/optimisticOfflineLock.html

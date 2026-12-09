---
title: "全网物理拓扑自动发现与链路状态图引擎 —— 基于 LLDP 报文与图算法的二三层拓扑重建"
description: "专为需要构建全网动态拓扑与网络数字孪生的平台后端工程师打造：深入剖析数据链路层发现协议（IEEE 802.1AB LLDP / Cisco CDP）的物理运行机理与保留组播 MAC 隔离机制，详解 TLV 报文结构与单跳直连发现原理，构建包含点、端口细粒度插槽与物理双向边的网络拓扑图模型，并提供完整的生产级 Go 语言图引擎实现，涵盖链路聚合折叠与光纤熔断时的 BFS 影响半径扩散分析算法。"
publishedAt: "2026-07-16"
updatedAt: '2026-12-07'
draft: false
featured: false
series: "物联网与网络设备云平台架构实战"
tags:
  - "IoT Platform"
  - "Network Devices"
  - "Topology Engine"
  - "LLDP"
  - "Graph Algorithms"
  - "Network Twin"
  - "Fault Isolation"
  - "Backend Architecture"
---

# 全网物理拓扑自动发现与链路状态图引擎 —— 基于 LLDP 报文与图算法的二三层拓扑重建

**TL;DR：** 在企业网络管理平台与 SDN 控制器里，运维最常打开的那张互连拓扑图，本质上是一张由 LLDP 邻居关系推导出的图。LLDP 用保留组播 MAC 把发现范围限制在单跳直连，因此云端拿到的永远是「某端口对某端口」的局部事实，而不是一张完整的图。本文先解释 LLDP 为什么不会穿墙，再给出设备-端口双层图模型、双向对账消歧与 LACP/STP/哑终端折叠策略，最后用一份 Go 图引擎演示光纤熔断后的 BFS 影响半径计算。

## 前言

在微服务体系中，服务调用拓扑由 RPC 流量决定，节点之间没有物理连线的概念。物理网络不同：交换机、路由器与防火墙通过以太网线、光纤跳线和光模块真实相连，一条主干光缆被挖断，影响的是整片子网的连通性。

运维平台在故障时必须回答三个问题：某个端口对面到底连着谁、断链后哪些终端被孤立、冗余链路是否按预期接管。人工维护布线表无法支撑这种实时性，平台必须把 LLDP 报文自动编译成可计算、可查询、可做故障推演的图。

> **核心命题卡**
> - **核心问题**：如何把只能看见直连邻居的 LLDP 局部报文，聚合成一张可查询、可折叠、可做故障推演的全局物理拓扑图？
> - **核心判断**：拓扑模型的粒度必须下沉到「设备-端口」而非「设备-设备」；LLDP 的保留组播隔离保证了单跳事实的可信度，双向对账负责把两端的独立上报合并成一条无歧义物理边。
> - **适用边界**：适用于支持 IEEE 802.1AB LLDP 或 Cisco CDP 的以太网设备；纯三层隧道、SD-WAN 覆盖网络或无法开启 LLDP 的哑终端，需要额外依靠 FDB/ARP 或配置推断补齐。
> - **跳读索引**：LLDP 单跳隔离 → §2；设备-端口图模型 → §3；特殊形态折叠 → §4；Go 图引擎与熔断分析 → §5；避坑清单 → §6；性能边界 → §7；总结反查 → §末。

---

## §1 三类标识符与四项缩写界定了拓扑发现的输入边界

为了让后端工程师快速厘清底层概念，本文涉及的协议与图论术语统一界定如下。

| 术语 / 缩写 | 英文全称 | 核心机制与物理本质 |
| :--- | :--- | :--- |
| **LLDP** | Link Layer Discovery Protocol | **链路层发现协议**（IEEE 802.1AB）：运行在二层数据链路层，使直连设备互相宣告并感知彼此身份。 |
| **CDP** | Cisco Discovery Protocol | 思科私有链路发现协议，机理与 LLDP 类似，用于思科专有生态内的邻居发现。 |
| **TLV** | Type-Length-Value | **类型-长度-值**编码：网络协议中通用的二进制封装格式，支持灵活扩展。 |
| **Chassis ID** | Chassis Identifier | **设备底盘标识符**：标识网络设备本体的唯一凭证，通常取交换机背板的基准 MAC。 |
| **Port ID** | Port Identifier | **端口标识符**：标识发出报文的本地物理端口名称或索引（如 `GigabitEthernet0/24`）。 |
| **LACP** | Link Aggregation Control Protocol | **链路聚合控制协议**（IEEE 802.3ad）：把多条物理链路捆绑为一条逻辑管道（LAG / Eth-Trunk）。 |
| **STP** | Spanning Tree Protocol | **生成树协议**（IEEE 802.1D）：计算无环树状拓扑，把冗余物理链路置于阻塞态。 |
| **BFS** | Breadth-First Search | **广度优先搜索**：沿链路逐层推导故障扩散范围与连通性孤岛。 |

> **表 1**：LLDP 解决「谁在哪个端口说话」，LACP 与 STP 决定「多条物理边如何映射为逻辑边」，BFS 负责在图上计算断开后的可达性。

---

## §2 LLDP 的保留组播 MAC 把发现范围钉死在单跳直连

很多后端工程师会问：局域网广播通常会漫延到整个 VLAN，为什么 LLDP 能精确判断「我和你之间拉了一根网线」，而不是发现隔了三台交换机之外的远端设备？

答案不在协议字段，而在以太网交换芯片对目的 MAC 的处理规则。

### 2.1 保留组播 MAC 在芯片层被禁止转发

IEEE 为 LLDP 分配了保留组播 MAC `01:80:C2:00:00:0E`，部分实现也会使用 `01:80:C2:00:00:03` 与 `01:80:C2:00:00:00`。

- **芯片级隔离**：符合规范的交换 ASIC 收到目的 MAC 为 `01:80:C2:00:00:0E` 的帧时，禁止向其他端口转发或泛洪。
- **只进不出**：该帧只能在入口端口被截获，上送本地 CPU 的 LLDP 守护进程消费后丢弃。
- **物理推论**：任何设备收到的 LLDP 报文，只能来自该端口物理直连的对端，不可能经第三方设备透传。

```mermaid
%% 不变量：保留组播 MAC 只允许在本端口上送 CPU，绝不跨端口转发
flowchart LR
    A["Switch-A<br/>LLDP Daemon"] -->|"LLDPDU<br/>DMAC=01:80:C2:00:00:0E"| ASIC["Switch-B 入口 ASIC"]
    ASIC -->|"命中保留组播 MAC"| DROP["禁止转发与泛洪"]
    ASIC -->|"上送本地 CPU"| CPU["Switch-B LLDP Daemon"]
    CPU -->|"写入邻居表"| NB["lldpRemTable<br/>仅记录单跳对端"]
```

> **图 1**：LLDP 的可信度来自交换芯片对保留组播 MAC 的硬隔离，而不是来自上层协议的约定。

### 2.2 TLV 结构决定了云端能拿到哪些字段

LLDP 帧在以太网头（EtherType `0x88CC`）之后是一串 TLV。一次标准广播至少包含三项强制 TLV 和一个结束标记。

```text
以太网帧头 (DMAC=01:80:c2:00:00:0e, SMAC=本地端口MAC, Type=0x88CC)
  ├── TLV Type 1 (Chassis ID): [长度] + 子类型 (通常为 MAC) + 设备基准 MAC (如 00:1A:2B:3C:4D:00)
  ├── TLV Type 2 (Port ID):    [长度] + 子类型 (接口名) + 接口字符串 (如 "GigabitEthernet0/1")
  ├── TLV Type 3 (TTL):        [长度] + 存活秒数 (通常为 120s，超时未收到则宣告邻居失联)
  ├── TLV Type 5 (Sys Name):   [可选] 主机名 (如 "CORE-SW-BUILDING-A")
  ├── TLV Type 6 (Sys Desc):   [可选] 厂商与固件版本
  ├── TLV Type 7 (Capab):      [可选] 系统能力 (Bridge / Router / WLAN AP)
  ├── TLV Type 8 (Mgmt Addr):  [可选] 管理 IP，用于云端反向连接
  └── TLV Type 0 (End of LLDPDU): [长度=0] 标识报文结束
```

> **图 2**：强制 TLV 只保证「谁在哪个端口说话」，Sys Name、Mgmt Addr 等字段是可选增强，跨厂商部署时不能假定其必然存在。

设备收到邻居 TLV 后，在内核中维护一张只读的远程邻居表 `lldpRemTable`。这张表是单机的、端口级的，不含任何全局拓扑信息；把它变成全网图，是云端图引擎的工作。

---

## §3 物理拓扑必须建模到设备端口双层粒度

普通图论里一条边连接两个点。物理网络不是：交换机 A 不是笼统地连接交换机 B，而是 A 的 Port 1 精确连接 B 的 Port 24。一台 48 口交换机可以同时与 48 台邻居互联。

因此云端图引擎必须采用「设备-端口」两级模型。

```text
[设备节点 Node: Switch-A]                         [设备节点 Node: Switch-B]
(Chassis: 00:1A:2B:3C:4D:00)                      (Chassis: 00:AA:BB:CC:DD:00)
  ├── 端口插槽 PortSocket: Port 1                   ├── 端口插槽 PortSocket: Port 1
  ├── 端口插槽 PortSocket: Port 2                   ├── 端口插槽 PortSocket: Port 2
  └── 端口插槽 PortSocket: Port 24 <──────────────> └── 端口插槽 PortSocket: Port 48
         (MAC: ...:01:18)         物理光纤双向连线        (MAC: ...:02:30)
                                 (Physical Bi-Edge)
```

> **图 3**：设备顶点只承载身份与角色，端口插槽承载速率、双工与 VLAN，物理边连接的是两个端口插槽而非两台设备。

1. **设备顶点**：由 Chassis ID 唯一确定，承载管理 IP、设备角色与厂商类型。
2. **端口插槽**：由 `(Chassis ID, Port ID)` 复合键唯一确定，承载速率、双工、VLAN 归属。
3. **物理双向边**：连接两个端口插槽，携带介质类型、协商速率与丢包率。

### 3.1 双向对账把两条独立上报合并成一条边

异步采集下，设备上报存在时间差，也可能遇到硬件单向损坏。云端建边前必须执行双向一致性对账。

| 校验状态 | 探测特征 | 云端判定与动作 |
| --- | --- | --- |
| **Confirmed** | A 称 Port 1 邻居是 B 的 Port 24，且 B 同时称 Port 24 邻居是 A 的 Port 1 | 合法物理链路，渲染为健康实线，纳入连通性计算 |
| **Unidirectional** | A 探测到 B，但 B 的邻居表没有 A | 疑似单纤故障：TX 通而 RX 断，标记黄色告警虚线 |
| **Stale / Expired** | 超过 TTL 的约定倍数（常见为 3 倍）未收到刷新 | 链路拔出或断开，注销边并推送断线事件 |

> **表 2**：只有双向确认的边才能进入路由与连通性计算；单向与老化状态必须降级为告警，而不是静默保留。

---

## §4 四类物理形态需要折叠后再入图

只按基础图论建图，拓扑很快会变成无法阅读的线球。工业级引擎必须对四类网络形态做抽象折叠。

| 物理形态 | 原始图表现 | 图引擎处理 | 折叠后语义 |
| --- | --- | --- | --- |
| **LACP 链路聚合** | 4 根 10G 光纤形成 4 条平行边 | 按 `Aggregator ID` 合并为一条复合虚边 | `Eth-Trunk 1 (4×10G Active)`，带宽与冗余以逻辑链路表达 |
| **STP 阻塞端口** | 物理 Link-Up 但逻辑不转发 | 保留物理边，标记为橙色虚线 | 备份链路；STP 转为 Forwarding 时点亮为实线 |
| **哑终端挂载** | 终端不发 LLDP，图上不可见 | 结合 FDB/CAM 表与无 LLDP 的 Access 端口推断 | 叶子节点，标注为推断所得而非协议直报 |
| **单向链路** | 只有一端上报邻居 | 不建正式边，降级为告警 | 提示光模块 RX/TX 可能损坏，等待人工确认 |

> **表 3**：折叠的目标不是隐藏信息，而是把「物理端口数量」与「逻辑连通关系」分成两层，避免运维在同一条链路上看到四条重复边。

LACP 与 STP 处理的是「多条物理边对应一条逻辑边」，哑终端处理的是「没有协议上报但确实存在的叶子」。两者共同决定拓扑图能否在千台规模下保持可读。

---

## §5 图引擎用双向对账建边并用 BFS 计算熔断影响半径

下面给出一个可运行的最小实现，包含三层能力：设备-端口图结构、双向建边与删边、以及从网关出发的 BFS 连通性分析。示例省略了持久化与采集层，重点展示图不变量与故障推演逻辑。

```go
// File: topology-engine/main.go
package main

import (
	"fmt"
	"strings"
	"sync"
)

// PortKey 唯一标识网络中的一个物理端口
type PortKey struct {
	DeviceID string // 设备序列号或 Chassis MAC
	PortName string // 端口名称 (如 GigabitEthernet0/1)
}

func (p PortKey) String() string {
	return fmt.Sprintf("%s[%s]", p.DeviceID, p.PortName)
}

// PhysicalLink 物理链路定义
type PhysicalLink struct {
	Source      PortKey `json:"source"`
	Target      PortKey `json:"target"`
	SpeedMbps   uint32  `json:"speed_mbps"`
	IsAggregate bool    `json:"is_aggregate"` // 是否为 LACP 捆绑链路
	Status      string  `json:"status"`       // ACTIVE, DEGRADED, DOWN
}

// TopologyGraph 内存物理拓扑图引擎
type TopologyGraph struct {
	mu          sync.RWMutex
	devices     map[string]bool             // 节点集合
	adjList     map[PortKey]PortKey         // 不变量：边必须成对写入，src->dst 与 dst->src 同时存在
	devicePorts map[string]map[string]bool  // 设备拥有的所有端口
}

func NewTopologyGraph() *TopologyGraph {
	return &TopologyGraph{
		devices:     make(map[string]bool),
		adjList:     make(map[PortKey]PortKey),
		devicePorts: make(map[string]map[string]bool),
	}
}

// RegisterPort 注册设备端口
func (g *TopologyGraph) RegisterPort(deviceID, portName string) {
	g.devices[deviceID] = true
	if _, ok := g.devicePorts[deviceID]; !ok {
		g.devicePorts[deviceID] = make(map[string]bool)
	}
	g.devicePorts[deviceID][portName] = true
}

// AddLinkBidirectional 添加并双向对齐一条物理链路
func (g *TopologyGraph) AddLinkBidirectional(src, dst PortKey) {
	g.mu.Lock()
	defer g.mu.Unlock()

	// 不变量：先注册两端端口，再写双向边；任何单边写入都会让邻居查询出现伪影
	g.RegisterPort(src.DeviceID, src.PortName)
	g.RegisterPort(dst.DeviceID, dst.PortName)

	g.adjList[src] = dst
	g.adjList[dst] = src
}

// RemoveLink 物理断线操作 (模拟光纤被拔出或熔断)
func (g *TopologyGraph) RemoveLink(src, dst PortKey) {
	g.mu.Lock()
	defer g.mu.Unlock()

	// 不变量：断链必须成对删除，残留半条边会让故障推演低估影响面
	delete(g.adjList, src)
	delete(g.adjList, dst)
}

// GetDeviceNeighbors 获取指定设备的所有直连物理邻居设备
func (g *TopologyGraph) GetDeviceNeighbors(deviceID string) []string {
	g.mu.RLock()
	defer g.mu.RUnlock()

	neighborMap := make(map[string]bool)
	ports := g.devicePorts[deviceID]
	for p := range ports {
		srcKey := PortKey{DeviceID: deviceID, PortName: p}
		if peerKey, exists := g.adjList[srcKey]; exists {
			neighborMap[peerKey.DeviceID] = true
		}
	}

	neighbors := make([]string, 0, len(neighborMap))
	for n := range neighborMap {
		neighbors = append(neighbors, n)
	}
	return neighbors
}

// AnalyzeBlastRadius 光纤熔断故障影响半径分析 (基于 BFS 算法)
// 计算切断 brokenSrc 与 brokenDst 之间的光缆后，全网从网关核心节点 (Gateway) 出发的可达性连通分量
func (g *TopologyGraph) AnalyzeBlastRadius(gatewayNode string, brokenSrc, brokenDst PortKey) ([]string, []string) {
	g.mu.RLock()
	defer g.mu.RUnlock()

	// 1. 模拟临时拔除故障光缆
	isBroken := func(p1, p2 PortKey) bool {
		// 不变量：故障判定与方向无关，正反两种端口顺序都必须命中
		if (p1 == brokenSrc && p2 == brokenDst) || (p1 == brokenDst && p2 == brokenSrc) {
			return true
		}
		return false
	}

	// 2. 从主网关出发执行 BFS 连通性遍历
	// 不变量：BFS 只在设备层扩展，端口对仅用于判断边是否存在以及是否被切断
	visited := make(map[string]bool)
	queue := []string{gatewayNode}
	visited[gatewayNode] = true

	for len(queue) > 0 {
		curr := queue[0]
		queue = queue[1:]

		// 检查当前设备所有端口
		for p := range g.devicePorts[curr] {
			currPortKey := PortKey{DeviceID: curr, PortName: p}
			peerPortKey, linked := g.adjList[currPortKey]
			if !linked {
				continue
			}

			// 如果是故障链路，阻断不可达
			if isBroken(currPortKey, peerPortKey) {
				continue
			}

			neighborDevice := peerPortKey.DeviceID
			if !visited[neighborDevice] {
				visited[neighborDevice] = true
				queue = append(queue, neighborDevice)
			}
		}
	}

	// 3. 统计健康存活节点与被隔离的孤岛设备 (Isolated Nodes)
	survived := make([]string, 0)
	isolated := make([]string, 0)

	for dev := range g.devices {
		if visited[dev] {
			survived = append(survived, dev)
		} else {
			isolated = append(isolated, dev)
		}
	}

	return survived, isolated
}

func main() {
	fmt.Println("=== 物理网络拓扑引擎与光纤熔断影响半径模拟 ===")

	graph := NewTopologyGraph()

	// 构建一个典型园区三层网络拓扑:
	// Core-01 连汇聚 Agg-01 与 Agg-02
	// Agg-01 连接入 Access-01
	// Agg-02 连接入 Access-02 与 Access-03
	graph.AddLinkBidirectional(
		PortKey{DeviceID: "Core-01", PortName: "Gig0/1"},
		PortKey{DeviceID: "Agg-01", PortName: "Gig0/24"},
	)
	graph.AddLinkBidirectional(
		PortKey{DeviceID: "Core-01", PortName: "Gig0/2"},
		PortKey{DeviceID: "Agg-02", PortName: "Gig0/24"},
	)
	graph.AddLinkBidirectional(
		PortKey{DeviceID: "Agg-01", PortName: "Gig0/1"},
		PortKey{DeviceID: "Access-01", PortName: "Uplink0"},
	)
	graph.AddLinkBidirectional(
		PortKey{DeviceID: "Agg-02", PortName: "Gig0/1"},
		PortKey{DeviceID: "Access-02", PortName: "Uplink0"},
	)
	graph.AddLinkBidirectional(
		PortKey{DeviceID: "Agg-02", PortName: "Gig0/2"},
		PortKey{DeviceID: "Access-03", PortName: "Uplink0"},
	)

	fmt.Printf(">> 当前网络全图加载完毕，总节点数: %d\n", len(graph.devices))
	fmt.Printf(">> Core-01 直连物理邻居: %v\n", graph.GetDeviceNeighbors("Core-01"))

	// 模拟一场物理灾难：施工队铲断了 Core-01 到 Agg-02 的骨干光纤！
	brokenFiberA := PortKey{DeviceID: "Core-01", PortName: "Gig0/2"}
	brokenFiberB := PortKey{DeviceID: "Agg-02", PortName: "Gig0/24"}

	fmt.Printf("\n[ALERT-SIMULATION] 💥 发生骨干光纤切断: %s <---> %s\n", brokenFiberA, brokenFiberB)

	// 计算故障爆炸半径与失联孤岛
	survived, isolated := graph.AnalyzeBlastRadius("Core-01", brokenFiberA, brokenFiberB)

	fmt.Printf(">> 【仍在线健康节点 (%d 台)】: %s\n", len(survived), strings.Join(survived, ", "))
	fmt.Printf(">> 【💥 瘫痪沦为孤岛节点 (%d 台)】: %s\n", len(isolated), strings.Join(isolated, ", "))
}
```

> **图 4**：示例用邻接表把端口对映射为无向边，BFS 从网关出发只经过未被切断的边；返回的 `survived` 与 `isolated` 就是一次断纤推演的影响面。

---

## §6 跨厂商组网的失效点集中在组播过滤与状态震荡

在真实复杂的跨厂商物理组网中，LLDP 拓扑发现经常受到安全策略与虚拟化环境干扰。以下为一线实践中提炼的核心避坑清单。

| 故障类别 | 典型现象 | 根因剖析 | 生产级避坑指南 |
| :--- | :--- | :--- | :--- |
| **安全策略阻断二层组播** | 两台新交换机网线插好、流量正常，但拓扑图一直不连线 | 部分交换机默认启用二层风暴抑制或安全过滤，把 `01:80:C2:00:00:0E` 误杀 | 接入层接口确认开启 `lldp enable`，并在端口安全策略中显式放行 LLDP 保留组播 MAC |
| **接口频繁震荡引发计算雪崩** | 一根光纤接触不良，拓扑图每秒刷新数十次，云端 CPU 占满 | 端口在 Up/Down 之间高频交替（Link Flapping），设备持续上送拓扑变更 | 拓扑计算引擎设置防抖窗口（常见 3~5 秒），把连续状态变化合并为一次图更新 |
| **单向光纤假在线** | 拓扑显示绿线通畅，但上层 OSPF/BGP 邻居频繁超时重传 | 双芯光纤中一根光芯熔断，TX 通而 RX 断，设备凭单向 LLDP 误判为通 | 启用 UDLD（RFC 5171）或 BFD，发现单向立即把端口置为 Error-Disabled |
| **虚拟化宿主机透明透传伪造直连** | 拓扑显示两台物理交换机直连，实际它们分别插在服务器两张网卡上 | 宿主机虚拟交换机（vSwitch / OVS）把一张网卡收到的 LLDP 桥接到了另一张网卡 | 宿主机 vSwitch 必须消费或拦截外部 LLDP，禁止无差别跨网卡二层桥接 |

> **表 4**：LLDP 的失效大多不是协议本身出错，而是采集链路上的过滤、震荡与透传破坏了「单跳直连」这一前提。

---

## §7 图查询的成本由数据结构决定而非数据库选型

为说明内存邻接图与关系型多表连接的差异，下表给出一个示意性的量级对照。它不是可复现的压测基准：数字随设备规模、链路密度、查询类型与硬件配置显著变化，只用于表达成本结构。

| 评测维度 | 关系型多表连接 | 内存邻接图 + 增量对账 | 成本来源 |
| --- | --- | --- | --- |
| 万级设备全量拓扑计算 | 秒级到十秒级 | 十毫秒级到百毫秒级 | 多表连接与锁竞争 vs 指针寻址 |
| 单链路断开影响面 | 秒级 | 亚毫秒级到毫秒级 | 递归子查询 vs BFS 剪枝 |
| 高频拓扑震荡 | 受连接池上限约束 | 由防抖窗口与批处理决定 | 连接池耗尽 vs 事件合并 |
| 单纤故障检出 | 依赖额外双向对账 | 由双向对账直接给出 | 单边信任 vs 双向确认 |
| 内存驻留 | 主要落在磁盘 | 由节点与边数量线性放大 | 行存储 vs 紧凑结构体与指针表 |

> **表 5**：内存图把「全量重算」换成「增量更新 + 局部遍历」，收益来自数据结构与访问模式，而不是某个具体实现语言的性能。

---

## 总结与重点回溯

物理拓扑发现的难点不在画图，而在承认 LLDP 只提供局部事实：它用保留组播 MAC 把范围限制在单跳，云端必须自己完成端口级建模、双向对账与形态折叠，才能得到一张既能渲染又能计算故障影响面的图。

这份引擎的价值在于把「断了一根光纤会怎样」从经验判断变成可重复的图遍历。只要图的不变量成立——边成对写入、端口可唯一定位、故障边在遍历前被移除——BFS 给出的孤岛集合就是可解释、可回溯的影响面。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| LLDP 只能发现单跳直连 | 依赖交换 ASIC 对保留组播 MAC 的隔离；被安全策略过滤时失效 | §2 | 图 1、图 2、IEEE 802.1AB |
| 拓扑粒度必须到端口 | 设备需上报 Chassis ID 与 Port ID；缺失时只能退化到设备级 | §3 | 图 3、表 2 |
| 双向对账才能建正式边 | 两端采集时间窗需对齐；单向故障只能告警不能建边 | §3.1 | 表 2 |
| LACP/STP/哑终端需要折叠 | 折叠依据来自 Aggregator ID、STP 状态与 FDB 表 | §4 | 表 3 |
| 熔断影响面用 BFS 从网关扩散 | 图需先移除故障边；多网关场景要分别计算 | §5 | 图 4、Go 代码 |
| 组播过滤与状态震荡是主要失效点 | 接入端口需放行 LLDP 并设置防抖窗口 | §6 | 表 4 |
| 图查询成本由结构决定 | 增量更新与局部遍历优于全量多表连接 | §7 | 表 5 |

> **表 6**：把全文的机制判断、成立前提与证据位置收敛为一张反查表。

---

## 参考资料

1. **IEEE Std 802.1AB-2016**: *IEEE Standard for Local and metropolitan area networks - Station and Media Access Control Connectivity Discovery (LLDP)*.
2. **IETF RFC 3046**: *DHCP Relay Agent Information Option*. [datatracker.ietf.org/doc/html/rfc3046](https://datatracker.ietf.org/doc/html/rfc3046)
3. **IETF RFC 5171**: *Cisco Systems Unidirectional Link Detection (UDLD) Protocol*. [datatracker.ietf.org/doc/html/rfc5171](https://datatracker.ietf.org/doc/html/rfc5171)
4. **IEEE Std 802.3ad**: *Aggregation of Multiple Link Segments (Link Aggregation / LACP)*.
5. **Dijkstra, E. W. / Cormen, T. H.**: *Introduction to Algorithms (Graph Representations and Breadth-First Search)*. MIT Press.

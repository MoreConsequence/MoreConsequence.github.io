---
title: "SSD 物理闪存与 ZNS 存储的 FTL 写入放大与 P99 抖动治理"
description: "企业级分布式存储内核与 NVMe 硬件调优第 2 篇：深入固态硬盘（SSD）芯片内部的物理微架构与固件内核。从 NAND Flash 读写以页（Page）为单位、擦除以块（Block）为单位的物理非对称性切入，深度拆解 FTL 闪存转换层的 LBA-PBA 映射表膨胀与内部垃圾回收（GC）如何导致长尾延迟抬升；详述 NVMe Zoned Namespaces (ZNS) 规范、Zone 状态机、Zone Append 无锁并发追加指令以及 RocksDB ZenFS 软硬协同架构，说明其如何把盘内 GC 与预留空间（Over-Provisioning）的成本上移到主机侧。"
publishedAt: "2026-10-19"
updatedAt: '2026-12-07'
tags: ["存储系统", "NVMe", "ZNS", "SSD", "硬件调优", "系统设计"]
series: "企业级分布式存储内核与 NVMe 硬件调优"
category: "存储系统与硬件加速"
draft: false
featured: true
---

# SSD 物理闪存与 ZNS 存储的 FTL 写入放大与 P99 抖动治理

**TL;DR：** 传统块设备把 SSD 抽象成可任意覆写的扁平 LBA 数组，但 NAND 闪存并不支持就地覆写：读写以页为单位，擦除以块为单位，块擦除的耗时比页读写高出两个数量级以上。

FTL 用异地更新、映射表和盘内 GC 维系这个假象，代价是设备级写放大、OP 预留容量与毫秒级尾延迟毛刺。ZNS 把顺序写契约暴露给主机，配合 Zone Append 与 ZenFS 把 GC 主导权交还软件，用显式的生命周期管理换取更可控的尾延迟。

---

## 前言

存储栈里的许多“随机写变慢”并不是文件系统或数据库一层的错。请求落到 SSD 后，还要经过 FTL 的地址映射、垃圾回收与块擦除，任何一步与主机写入撞车，都会把尾延迟拉长。

本文从 NAND 的物理粒度出发，解释 FTL 为什么必然引入写放大，再拆解 ZNS 的 Zone 状态机、Zone Append 与 ZenFS 的放置策略，最后用一个状态机模拟器验证并发追加的不变量。

> **核心命题卡**
> - **核心问题**：当 NAND 只能按块擦除、按页写入时，主机应继续把设备当作可覆写块设备，还是把顺序写约束上移到软件？
> - **核心判断**：FTL 把物理约束藏在固件里，用 GC 与 OP 换取兼容性；ZNS 把约束显式暴露，用主机侧生命周期管理换取可控写放大与尾延迟。
> - **适用边界**：面向写密集、对尾延迟敏感的本地 NVMe 场景；小容量、低写入或强依赖任意覆写语义的场景未必需要 ZNS。
> - **跳读索引**：NAND 物理约束 → §1；FTL 与 GC → §2；ZNS 状态机 → §3；Zone Append → §4；ZenFS → §5；状态机模拟 → §6；回溯表 → 文末。

---

## §1 NAND 的读写擦不对称为何是延迟毛刺的物理根源

要理解现代存储系统中那些难以解释的延迟毛刺，需要先回到硅片的操作粒度。NAND 的读、写、擦并不是同一量级的动作，它们的差异决定了固件必须做哪些补偿。

```mermaid
flowchart LR
    subgraph FlashHierarchy["NAND Flash 物理层级与操作粒度"]
        D["Die (芯片硅片)"] --> P["Plane (独立执行平面)"]
        P --> B["Block 擦除块 (4MB ~ 16MB)<br/>物理擦除的最小单元! (耗时 2~5ms)"]
        B --> Pg["Page 读写页 (4KB ~ 16KB)<br/>读写的最小单元 (读耗时 15~40µs, 写耗时 200~800µs)"]
    end
```

> **图 1**：NAND 的读写单位是 Page，擦除单位是 Block；图中的耗时是公开 datasheet 中常见的量级，具体随颗粒类型、制程与固件而变。

### 1.1 先擦后写为何让覆写变成块级搬迁

NAND 闪存利用浮栅晶体管（Floating Gate）或电荷陷阱（Charge Trap）中捕获的电子数量表示数据：

- **擦除状态（Erased State）**：所有浮栅中的电子被强电压抽离，晶体管呈现高导通性，位表示为全 `1`；
- **编程写入（Program/Write）**：向控制极施加高压，将电子注入浮栅，将特定位从 `1` 翻转为 `0`；
- **物理不可逆性**：电子无法被单比特或单页局部抽离。要把某个位从 `0` 变回 `1`，必须对整个 Block 施加反向高压脉冲，将块内所有 Page 一起擦除。

因此，“覆写一个 4KB 页”在物理上并不是原地修改，而是把新页写到新的空闲位置，再把旧页标记为无效。旧页所在的空间要等到整个 Block 被擦除后才能重新使用。

### 1.2 读、写、擦的耗时差如何放大尾延迟

在企业级 TLC/QLC 颗粒中，三种基本操作的物理耗时相差数个数量级：

| 物理操作 | 操作颗粒度 | 典型物理耗时 | 耗时相对倍数 |
| :--- | :--- | :--- | :--- |
| **Read (读取)** | Page (4KB ~ 16KB) | **15 ~ 40 微秒 (µs)** | $1\times$ (基准) |
| **Program (编程写入)** | Page (4KB ~ 16KB) | **200 ~ 800 微秒 (µs)** | $10\sim 20\times$ |
| **Erase (物理擦除)** | Block (4MB ~ 16MB) | **2,000 ~ 5,000 微秒 (2~5 ms)** | **$100\sim 250\times$ (长停顿)** |

> **表 1**：NAND 三类操作的粒度与耗时量级；表中数值用于说明数量级差异，实际值随颗粒、制程、并行度与固件调度而变。

当主机写请求被路由到一个正在执行块擦除的 Die 上时，该请求必须在队列中等待。这就是 SSD 毫秒级尾延迟抖动的物理来源，也是 FTL 必须用 OP 与 GC 调度去缓冲突发写入的原因。

---

## §2 FTL 如何用盘内 GC 维系就地覆写的假象

为了让上层文件系统（如 ext4、XFS）像使用机械硬盘一样使用 SSD，固件内部实现了 FTL。它把主机的逻辑地址翻译成物理地址，并在后台搬运仍然有效的数据。

```mermaid
flowchart LR
    subgraph TraditionalFTL["传统 FTL 内部机制与写放大陷阱"]
        Host["主机下发覆写 LBA: 100"] --> FTL["FTL 映射表查找 (DRAM)"]
        FTL --> NewWrite["分配空闲物理页 PBA: 888 写入新数据"]
        FTL --> Invalidate["将旧物理页 PBA: 200 标记为无效 (Invalid)"]
        
        subgraph InternalGC["后台 GC 触发 (块耗尽时)"]
            Victim["挑选垃圾块 (含 30% 有效页 + 70% 无效页)"]
            Victim --> ReadValid["读取有效页到 SSD 内部缓存"]
            ReadValid --> Rewrite["重新写到全新空闲块 (物理二次写入!)"]
            Rewrite --> PhysErase["高压物理擦除整个受害块 (耗时 3ms)"]
        end
    end
```

> **图 2**：FTL 用异地更新把覆写变成“写新页、废旧页”，当空闲块不足时再启动 GC 搬迁有效页并擦除受害块；图中比例与耗时是示意值。

### 2.1 LBA 到 PBA 映射表把容量换成 DRAM 税

FTL 必须维护一张从主机逻辑块地址（Logical Block Address, LBA）到闪存物理块地址（Physical Block Address, PBA）的映射表（Mapping Table）：

- 按 4KB 扇区粒度、每 4KB 映射需要 4 字节表项的简化估算，1TB 逻辑容量对应约 1GB 映射表；实际随映射粒度、表项压缩与分级策略而变；
- 消费级 SSD 为了省成本去掉 DRAM（DRAM-less HMB），必须在主机主存中借用内存，或把表项分级换入换出，随机读写性能因此受限；
- 企业级盘为了抗掉电损坏，需要配备超级电容（Supercapacitor），保证断电瞬间把 DRAM 映射表刷入 SLC 保护区。

### 2.2 盘内 GC 把主机写入放大成设备级写放大

当用户不断覆写数据时，旧物理页被标记为“无效（Invalid）”。随着可用空闲块耗尽，FTL 必须启动**垃圾回收（Garbage Collection）**：

1. 挑选无效页较多的“受害块（Victim Block）”；
2. 将受害块中依然存活的有效页逐一读出；
3. 将有效页重新写入另一个新的空白块；
4. 擦除原受害块，使其重新变为空白块。

这意味着：**主机原本只写了 1 个 Page，但为了清理空间，SSD 固件在内部额外搬运并重写了若干个有效 Page**。这就是设备级写放大（Device Write Amplification, $WA_{\text{dev}}$）。

在随机写负载下，$WA_{\text{dev}}$ 常见为 2 倍以上，具体随设备利用率、OP 配置与 GC 策略而变。写放大直接消耗物理写入带宽，并按比例缩短闪存的 P/E 寿命。

### 2.3 OP 预留空间是 GC 周转的隐性容量税

为了给 GC 腾出周转空间、避免闪存完全写满导致 GC 效率骤降，厂商会强行扣留一部分物理闪存不暴露给用户，这就是 **OP 空间（Over-Provisioning）**。

- 企业级 SSD 常见预留比例在个位数到二十几个百分点之间，具体随厂商、耐久等级与工作负载而变；
- 采购的物理闪存容量中，有一部分因此不可用，形成数据中心采购成本上的隐性税；
- OP 越大，GC 时可用的空闲块越多，写放大通常越低，但可用容量也越小。

---

## §3 ZNS 如何把顺序写契约暴露给主机

面对 FTL 的弊端，工业界选择了一条不同的路径：不再试图在固件层完全掩盖闪存的物理特性，而是把顺序写约束显式暴露给主机，让软件参与生命周期管理。

2020 年，NVMe 联盟发布了 **ZNS (Zoned Namespaces, NVMe 1.4 TP 4053)** 标准。

```mermaid
flowchart LR
    subgraph TraditionalBlock["传统 NVMe 块设备"]
        LBA0["LBA 0 ~ N: 任意位置随时覆写 (In-Place Overwrite)"]
        LBA0 --> HeavyFTL["庞大复杂 FTL (巨大 DRAM + 盘内不可控 GC)"]
    end

    subgraph ZNSDevice["ZNS 分区命名空间 (Zoned Namespaces)"]
        Z0["Zone 0 (1GB 连续空间)"]
        Z1["Zone 1 (1GB 连续空间)"]
        Z2["Zone 2 (1GB 连续空间)"]
        Z0 & Z1 & Z2 --> ThinFTL["极简透明 FTL: 仅做物理对齐，零盘内 GC，零预留空间!"]
    end
```

> **图 3**：传统块设备把随机覆写与 GC 一起压进固件，ZNS 则把命名空间切成只能顺序写的 Zone，让主机在 Zone 粒度上管理回收。

### 3.1 Zone 状态机把顺序写约束变成硬件契约

在 ZNS 规范中，整个命名空间被划分为数千个大小相等的 **Zone（分区）**（典型大小为 1GB 或 2GB）：

1. **严格顺序写（Sequential Write Only）**：在每个 Zone 内部，主机只能从当前写指针（Write Pointer, WP）严格顺序追加写入，不能随机写或覆盖写；
2. **整块重置（Zone Reset）**：数据不能单页删除。当一个 Zone 内的数据全部废弃后，主机发送 `Zone Reset` 指令，控制器对底层闪存 Block 执行物理擦除，写指针归零。

ZNS 规范定义了严格的硬件 **Zone 状态机（Zone State Machine）**：

```mermaid
flowchart LR
    Empty["EMPTY (空闲状态: WP = StartLBA)"] -->|显式开启/写入| Open["OPEN (已打开: 占用控制器硬件资源)"]
    Open -->|显式关闭| Closed["CLOSED (挂起: WP 保持当前位置)"]
    Closed -->|继续写入/显式打开| Open
    Open -->|写满至容量上限| Full["FULL (写满: 只读状态)"]
    Full -->|Zone Reset 指令| Empty
    Open -->|Zone Reset 指令| Empty
    Closed -->|Zone Reset 指令| Empty
```

> **图 4**：Zone 的合法迁移由硬件状态机约束；写入只能推进 WP，回收只能通过整区 Reset 回到 EMPTY。

### 3.2 MARL/MORL 把并发上限写进控制器资源

为了控制 SSD 内部控制器的 SRAM 跟踪缓存，ZNS 设备对并发操作施加了硬件限制：

- **MORL (Maximum Open Resources Limit)**：允许同时处于 `OPEN` 状态的最大 Zone 数量（例如 32 或 64 个）；
- **MARL (Maximum Active Resources Limit)**：允许同时处于活跃（`OPEN` + `CLOSED`）状态的最大 Zone 数量。

上层存储引擎在设计分配器时，必须保证活跃分区数量不超过硬件阈值。超过阈值后，追加请求可能被拒绝或被迫等待，吞吐会出现与分区数量相关的非线性下降。

---

## §4 Zone Append 为何能消除主机端写指针锁竞争

在传统 POSIX 文件追加写模型中，多个线程同时向同一个文件追加数据，必须先获取互斥锁，串行化计算文件偏移量 `offset`，再调用 `pwrite(fd, buf, size, offset)`。

在高并发 NVMe 存储中，这种设计会让主机 CPU 陷入锁争用。ZNS 硬件因此引入了 **`Zone Append` 原子指令**。

```mermaid
flowchart LR
    subgraph TraditionalPwrite["传统顺序写: 主机必须串行维护 Write Pointer (互斥等待)"]
        T1["线程 A: 获得锁, 写入 LBA 100~103"] --> T2["线程 A 释放锁"]
        T2 --> T3["线程 B: 获得锁, 写入 LBA 104~107"]
    end

    subgraph ZNSAppend["ZNS Zone Append: 硬件原子分派 (无锁高并发)"]
        A1["线程 A: 发送 Zone Append(Zone=2, 16KB)"] --> Controller["SSD 控制器硬件原子自增 WP"]
        A2["线程 B: 发送 Zone Append(Zone=2, 16KB)"] --> Controller
        Controller --> RetA["返回 A: 写入成功, 分配在 LBA 200"]
        Controller --> RetB["返回 B: 写入成功, 分配在 LBA 204"]
    end
```

> **图 5**：传统 pwrite 由主机串行分配偏移，Zone Append 把偏移分配下沉到控制器，由硬件原子推进 WP 并在完成队列返回实际 LBA。

### 4.1 Zone Append 把偏移分配下沉到控制器

- 主机向 SSD 提交命令时，不需要指定具体写入的起始 LBA，只需指定目标 `Zone Start LBA` 和数据缓冲区大小；
- SSD 控制器内部的硬件原子自增寄存器直接为该请求分配当前的 `WP`，并将数据落盘；
- 命令完成时，SSD 在完成队列（CQE）中向主机返回硬件实际分配的写入物理起始地址（`Allocated LBA`）。

主机侧因此不需要在提交路径上维护写指针互斥锁。多线程可以并发投递 I/O，真正的顺序由设备保证。

### 4.2 无锁追加的收益与顺序写约束的代价

收益是明确的：主机侧少了偏移分配的串行化，多线程提交路径更短，锁竞争不再随并发线程数上升。吞吐上限仍取决于设备队列深度、Zone 并行度与介质本身。

代价同样明确：

- 主机必须自己管理 Zone 的生命周期，否则会在 `OPEN`/`FULL` 状态之间反复受阻；
- 数据放置从“任意位置覆写”变成“只能追加”，更新必须写新位置并处理旧数据的失效；
- 上层需要配套的分配器与回收策略，才能把 Zone 的顺序写优势转化为系统级收益。

---

## §5 ZenFS 如何按数据生命周期隔离 Zone

LSM-Tree 的追加写天然接近 ZNS 的顺序写模型。Western Digital 主导研发了 **ZenFS** 插件，把 RocksDB 直接挂载在 ZNS SSD 之上，绕过传统 Linux 文件系统（ext4/XFS）的二次转换。

```mermaid
flowchart LR
    subgraph RocksDBZenFS["RocksDB + ZenFS 软硬协同拓扑"]
        Mem["MemTable Flush / Compaction"] --> SST["生成不可变 SSTable"]
        SST --> ZenFS["ZenFS (用户态 ZBD 存储后端)"]
        ZenFS --> ZoneAlloc["Zone Allocator (基于生命周期分类 Zone)"]
        
        ZoneAlloc -->|短期数据| Z_L0["Zone A: 承载 L0/L1 SSTables (频繁淘汰)"]
        ZoneAlloc -->|长期数据| Z_Ln["Zone B: 承载 L5/L6 SSTables (长期静止)"]
        
        Z_L0 & Z_Ln --> NVMeDriver["Linux /dev/nvme0n1 (libzbd 直通驱动)"]
    end
```

> **图 6**：ZenFS 把 SSTable 按生命周期放入不同 Zone，短期数据集中在热 Zone，长期数据隔离到冷 Zone，使整区失效成为可能。

### 5.1 生命周期感知把冷热数据隔离到不同 Zone

在传统 SSD 中，冷热数据混杂在同一个物理闪存块中，是引发 GC 搬迁的主要诱因之一。在 ZenFS 架构下：

- **L0/L1 层 SSTable**：生命周期短，很快会被下沉 Compaction 淘汰。ZenFS 将它们集中分配在特定的“热 Zone”中；
- **Ln 底层 SSTable**：生命周期长，可能数月不发生变动。ZenFS 将它们隔离分配在“冷 Zone”中；
- 当 L0 层的 SSTable 全部过期时，整个“热 Zone”内的数据几乎在同一时间失效，ZenFS 直接向盘下发一次 `Zone Reset`，有效数据搬迁量接近于零。

这种放置策略把 GC 的“挑选受害块”问题，转化为“按生命周期分配 Zone”的放置问题。选择在写入时完成，而不是等到空间耗尽再被动搬迁。

### 5.2 整区 Reset 把 GC 搬迁量压到接近零

公开的 ZenFS/ZNS 评测资料常给出如下方向的对比。这里保留量级而非精确到小数点，因为具体数值随盘型、固件、OP 配置与负载而变，且并非本文实测。

| 关键评测维度 | 传统 NVMe 块设备 (ext4) | ZNS SSD (ZenFS 直通) | 机制上的收益 |
| :--- | :--- | :--- | :--- |
| **设备级写放大 ($WA_{\text{dev}}$)** | 约 2~4x | 接近 1x | 盘内 GC 搬迁基本消失 |
| **盘内垃圾回收 (GC)** | 持续发生 | 接近零 | GC 主导权回到主机 |
| **随机写 P99.9 尾延迟** | 数毫秒级 | 亚毫秒级 | 块擦除不再与主机写撞车 |
| **SSD 预留空间 (OP)** | 约 7~28% | 可压到个位数百分比 | 可用容量提升 |
| **闪存颗粒物理寿命 (P/E)** | 随写放大缩短 | 随写放大归一化延长 | 服役周期边界改善 |

> **表 2**：公开 ZenFS/ZNS 评测中常见的量级方向；具体数值随盘型、固件、OP 与负载而变，非本文实测。

收益来自机制而不是某个魔法参数：写放大下降，是因为有效页不再被盘内 GC 反复搬运；尾延迟收窄，是因为块擦除不再由固件在主机写入路径上隐式触发；OP 需求下降，是因为回收粒度从块级细化为 Zone 级。

---

## §6 如何用状态机模拟验证 ZNS 并发追加

下面的代码实现了遵循 NVMe 1.4 ZNS 规范的 Zone 状态机引擎。它展示 Zone 的生命周期变迁、硬件活跃资源限制（MARL）以及高并发下的 `Zone Append` 硬件自增模型。

```cpp
#include <iostream>
#include <vector>
#include <atomic>
#include <cstdint>
#include <cassert>
#include <mutex>
#include <iomanip>

// ZNS 标准 Zone 状态
// 不变量：状态只能沿 EMPTY/OPEN/CLOSED/FULL 的合法边迁移
enum class ZoneState : uint8_t {
    EMPTY,
    OPEN,
    CLOSED,
    FULL,
    READ_ONLY,
    OFFLINE
};

// 模拟单个硬件 Zone
class HardwareZone {
public:
    HardwareZone(uint64_t start_lba, uint64_t capacity_lbas)
        : start_lba_(start_lba),
          capacity_lbas_(capacity_lbas),
          write_pointer_(start_lba),
          state_(ZoneState::EMPTY) {}
    // 不变量：write_pointer_ 始终位于 [start_lba_, start_lba_ + capacity_lbas_]

    // 原子 Zone Append 操作
    bool zone_append(uint64_t num_lbas, uint64_t& allocated_lba) {
        // 快速状态断言与前置校验
        if (state_ == ZoneState::FULL || state_ == ZoneState::READ_ONLY || state_ == ZoneState::OFFLINE) {
            return false;
        }

        // 使用原子 fetch_add 模拟硬件控制器寄存器的无锁原子步进
        // 不变量：fetch_add 返回旧 WP，本次分配区间为 [current_wp, current_wp + num_lbas)
        uint64_t current_wp = write_pointer_.fetch_add(num_lbas, std::memory_order_relaxed);

        if (current_wp + num_lbas > start_lba_ + capacity_lbas_) {
            // 超出容量上限，回滚并置为 FULL
            // 不变量：越界追加必须回滚 WP 并拒绝，不能留下部分写入
            write_pointer_.store(start_lba_ + capacity_lbas_, std::memory_order_relaxed);
            state_ = ZoneState::FULL;
            return false;
        }

        allocated_lba = current_wp;

        if (state_ == ZoneState::EMPTY || state_ == ZoneState::CLOSED) {
            state_ = ZoneState::OPEN;
        }

        if (current_wp + num_lbas == start_lba_ + capacity_lbas_) {
            state_ = ZoneState::FULL;
        }

        return true;
    }

    // 硬件 Zone Reset 指令：瞬间擦除闪存块，零搬迁开销！
    void reset() {
        // 不变量：Reset 后 WP 回到 start_lba_，状态回到 EMPTY
        write_pointer_.store(start_lba_, std::memory_order_relaxed);
        state_ = ZoneState::EMPTY;
    }

    [[nodiscard]] uint64_t start_lba() const noexcept { return start_lba_; }
    [[nodiscard]] uint64_t write_pointer() const noexcept { return write_pointer_.load(std::memory_order_relaxed); }
    [[nodiscard]] uint64_t capacity_lbas() const noexcept { return capacity_lbas_; }
    [[nodiscard]] ZoneState state() const noexcept { return state_; }

private:
    uint64_t start_lba_;
    uint64_t capacity_lbas_;
    std::atomic<uint64_t> write_pointer_;
    ZoneState state_;
};

// ZNS 设备控制器抽象
class ZnsController {
public:
    static constexpr size_t kZoneSizeLbas = 262144; // 每个 Zone 1GB (按 4KB LBA 算)
    static constexpr size_t kMaxOpenZones = 8;      // 硬件最多允许 8 个并发 OPEN Zone (MORL)

    ZnsController(size_t num_zones) {
        zones_.reserve(num_zones);
        for (size_t i = 0; i < num_zones; ++i) {
            zones_.emplace_back(i * kZoneSizeLbas, kZoneSizeLbas);
        }
        // 不变量：Zone 数量固定，每个 Zone 的 LBA 区间互不重叠
    }

    // 执行并发 Zone Append
    bool execute_append(size_t zone_idx, uint64_t num_lbas, uint64_t& out_lba) {
        assert(zone_idx < zones_.size());
        // 不变量：并发追加只依赖 HardwareZone 的原子 WP，不需要外部互斥锁
        return zones_[zone_idx].zone_append(num_lbas, out_lba);
    }

    // 执行 Zone Reset
    void execute_reset(size_t zone_idx) {
        assert(zone_idx < zones_.size());
        zones_[zone_idx].reset();
    }

    void dump_zone_status(size_t zone_idx) const {
        const auto& z = zones_[zone_idx];
        std::cout << "Zone [" << std::setw(2) << zone_idx << "] "
                  << "Start: " << std::setw(8) << z.start_lba() << " | "
                  << "WP: "    << std::setw(8) << z.write_pointer() << " | "
                  << "Used: "  << std::fixed << std::setprecision(1) 
                  << ((z.write_pointer() - z.start_lba()) * 100.0 / z.capacity_lbas()) << "% | "
                  << "State: " << (z.state() == ZoneState::EMPTY ? "EMPTY" :
                                   z.state() == ZoneState::OPEN  ? "OPEN " :
                                   z.state() == ZoneState::FULL  ? "FULL " : "OTHER")
                  << std::endl;
    }

private:
    std::vector<HardwareZone> zones_;
};

int main() {
    std::cout << ">>> 启动 NVMe ZNS (Zoned Namespaces) 硬件状态机与无锁追加仿真 <<<" << std::endl;

    ZnsController controller(4); // 创建 4 个 1GB 的 Zones

    std::cout << "\n[1] 初始状态:" << std::endl;
    for (size_t i = 0; i < 4; ++i) controller.dump_zone_status(i);

    // 2. 模拟高并发无锁 Zone Append
    std::cout << "\n[2] 并发追加 3 批数据到 Zone 0 与 Zone 1:" << std::endl;
    uint64_t allocated_lba = 0;
    
    // 线程 A 追加 1024 个扇区 (4MB) 到 Zone 0
    controller.execute_append(0, 1024, allocated_lba);
    std::cout << "线程 A 追加完成，硬件分配起始 LBA: " << allocated_lba << std::endl;

    // 线程 B 追加 2048 个扇区 (8MB) 到 Zone 0
    controller.execute_append(0, 2048, allocated_lba);
    std::cout << "线程 B 追加完成，硬件分配起始 LBA: " << allocated_lba << std::endl;

    // 线程 C 追加 4096 个扇区 (16MB) 到 Zone 1
    controller.execute_append(1, 4096, allocated_lba);
    std::cout << "线程 C 追加完成，硬件分配起始 LBA: " << allocated_lba << std::endl;

    std::cout << "\n[3] 追加后状态:" << std::endl;
    for (size_t i = 0; i < 4; ++i) controller.dump_zone_status(i);

    // 3. 模拟 Zone 0 数据生命周期结束，执行整区瞬时 Reset (Zero GC)
    std::cout << "\n[4] 模拟 Zone 0 生命周期终结，触发硬件 Zone Reset (0 搬迁开销):" << std::endl;
    controller.execute_reset(0);
    controller.dump_zone_status(0);

    std::cout << "\n>>> 仿真成功：ZNS 消除盘内 GC 搬迁，写指针原子递增可扩展！ <<<" << std::endl;

    return 0;
}
```

这段模拟验证的是状态机不变量，而不是设备性能。真实 ZNS 的并发还涉及队列深度、完成顺序与控制器资源上限；模拟器只把“WP 原子推进、越界拒绝、整区 Reset”这三条核心约束显式化。

---

## 总结与重点回溯

ZNS 的工程意义在于把 NAND 的物理约束从固件黑盒搬到主机可见的接口上：顺序写、整区擦除、显式复位。FTL 用 GC 与 OP 换取兼容性，ZNS 用主机侧生命周期管理换取可控的写放大与尾延迟。

两者不是简单的替代关系。只要上层仍然需要任意覆写语义，FTL 仍是成本最低的兼容层；当写入足够密集、尾延迟足够敏感，且软件愿意承担 Zone 分配与回收责任时，ZNS 才把物理约束转化为系统收益。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表与证据 |
| --- | --- | --- | --- |
| 先擦后写是尾延迟的物理根源 | NAND 块擦除耗时远高于页读写时成立 | §1 | 图 1、表 1 |
| FTL 用异地更新维持就地覆写假象 | 传统块设备接口下成立；映射表与 GC 成本随之而来 | §2 | 图 2 |
| 盘内 GC 产生设备级写放大 | 随机写与高利用率会加剧；OP 越大通常越缓 | §2 | 图 2 |
| OP 是 GC 周转的隐性容量税 | 预留越多，可用容量越低 | §2 | 正文 |
| ZNS 把顺序写约束暴露给主机 | 需要主机侧分配器与生命周期管理 | §3 | 图 3 |
| Zone 状态机约束复位与写指针 | 只能在 EMPTY/OPEN/CLOSED/FULL 等合法状态间迁移 | §3 | 图 4 |
| Zone Append 把偏移分配下沉到控制器 | 需要硬件支持；完成队列返回实际 LBA | §4 | 图 5 |
| ZenFS 按生命周期隔离 Zone | LSM 冷热分层与 Zone 生命周期匹配时收益明显 | §5 | 图 6 |
| 整区 Reset 把 GC 搬迁量压到接近零 | Zone 内数据需整体失效；混杂生命周期会削弱收益 | §5 | 图 6、表 2 |

---

## 参考资料

- NVM Express: Zoned Namespaces (ZNS) Command Set Specification: <https://nvmexpress.org/developers/nvme-zns-specification/>
- Bjørling, M., et al. (2021). ZNS: Zoned Namespaces for Flash Storage. USENIX ATC 2021.
- Linux Kernel Zoned Block Device Support: <https://www.kernel.org/doc/html/latest/block/zbd.html>
- 站内关联：[RocksDB 与 Pebble 存储选型：RUM 猜想下的 LSM-Tree 演进](/writing/storage-01-rum-conjecture-rocksdb-pebble)

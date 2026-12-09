---
title: "零 GC 内存工程的内存预分配、对象池与堆外直接内存设计"
description: "超低延迟与金融级高性能交易系统架构第 4 篇：深入纳秒级低延迟系统中的零垃圾回收（Zero-GC）与极致内存管理。彻底剖析标准堆内存分配器 malloc/ptmalloc 的分箱锁竞争与内存碎片，揭秘 JVM/Go 运行时 GC 停顿对交易 P99.99 延迟的毁灭性打击；详解系统启动期内存预分配（Pre-allocation）、连续数组侵入式对象池（Intrusive Object Pool）、堆外直接内存（Off-Heap）与零拷贝指针重映射，并给出规避逃逸分析的生产级无垃圾编码铁律与 C++20 缓存行对齐定长内存池实现。"
publishedAt: "2026-10-15"
updatedAt: '2026-12-07'
tags: ["高并发与高性能架构", "HFT", "零GC", "内存管理", "堆外内存", "系统设计"]
series: "超低延迟与金融级高性能交易系统架构"
category: "高并发与高性能架构"
draft: false
featured: true
---

# 零 GC 内存工程的内存预分配、对象池与堆外直接内存设计

**TL;DR：** 在 HFT 与超低延迟撮合系统中，运行期的每一次堆分配都可能把 P99.99 延迟推向微秒甚至毫秒级。零 GC 内存工程的做法是把内存生命周期整体前移：冷启动时预分配并锁定大页，热路径只用连续数组上的侵入式对象池，跨语言边界的数据则直接以堆外裸内存承载。

## 前言

普通业务系统可以接受 GC 停顿与 `malloc` 抖动，因为它们的延迟预算以毫秒计。HFT 的延迟预算以百纳秒计，一次分箱锁争用、一次缺页中断或一次 Safepoint 停顿，就足以让撮合引擎错过整段行情。

零 GC 不是一句「不要 `new`」。它要求把内存的所有权、生命周期与访问路径全部显式化：谁在什么时刻分配、内存位于哪一层、热路径是否会产生任何隐式分配。

> **核心命题卡**
> - **核心问题**：在托管语言运行时与通用分配器都可能引入不可控停顿时，交易系统如何把内存访问约束为可预测的常数时间？
> - **核心判断**：零 GC 的关键不在「少分配」，而在把分配移出热路径；预分配、连续对象池与堆外内存分别解决缺页、碎片与跨语言对象头三类成本。
> - **适用边界**：适用于可控制启动流程、能预估容量上界的撮合与风控链路；容量不可预估、需要弹性伸缩的通用服务不应照搬固定池。
> - **跳读索引**：分配与 GC 的尾延迟 → §1；预分配与大页锁定 → §2；侵入式对象池 → §3；堆外内存 → §4；逃逸分析 → §5；数字读法 → §6；判据总表 → §末。

---

## §1 动态分配与 GC 为何是尾延迟的天敌

通用分配器与托管运行时的目标都是让开发者不必关心内存。代价是热路径上多出了分箱查找、锁、缺页与屏障；这些成本在平均值里不显眼，却集中体现在尾部分位数。

```mermaid
flowchart LR
    subgraph TraditionalHeap["传统动态堆分配路径 (数十纳秒 ~ 毫秒级抖动)"]
        T1["业务线程触发 malloc() / new"] --> T2["查找 ptmalloc2 bin / jemalloc arena"]
        T2 --> T3{"当前 bin 是否有空闲块?"}
        T3 -- 无空闲 --> T4["触发 brk / mmap 系统调用进入内核态"]
        T3 -- 有碎片 --> T5["链表合并与跨线程锁争用"]
        T4 --> T6["更新页表 / 触发内核缺页异常 (Page Fault)"]
        T5 --> T7["JVM/Go 触发 GC 标记与 Safepoint 全局停顿"]
    end

    subgraph ZeroGCEngineering["零 GC 预分配架构 (恒定个位数纳秒量级)"]
        Z1["系统冷启动: 预先 mmap 锁死大页物理内存"] --> Z2["构建连续扁平无锁对象池 (Flat Array Pool)"]
        Z2 --> Z3["热路径: 指针偏移 / 侵入式索引递增 O(1)"]
        Z3 --> Z4["退出即丢弃 / 归还空闲索引, 绝不触发 OS 调用与 GC"]
    end
```

> **图 1**：传统堆分配与零 GC 预分配的两条路径——前者在热路径上引入系统调用、缺页与 GC 停顿，后者把成本整体前移到冷启动。

### `ptmalloc2` 的内耗为何出现在尾部分位数

在 C/C++ 中，不使用 Java/Go 并不等于没有内存管理成本。glibc 的 `malloc()` 同样是热路径上的变量：

- 多分箱寻址：Fast bins、Unsorted bin、Small bins 与 Large bins 覆盖不同尺寸；请求与历史块不完全吻合时，分配器需要遍历链表，甚至拆分或合并内存块。
- 内核态穿透：用户态堆耗尽后，分配器通过 `brk()` 或 `mmap()` 向内核索要虚拟内存，延迟量级从纳秒跳到微秒。
- 缺页中断：`mmap` 只建立虚拟地址映射，首次写入才触发缺页，由内核分配物理页并填充页表项。

单次缺页的成本与内核版本、页大小和内存压力相关，公开资料常给出微秒量级。对一笔撮合而言，这已经足以改变排队位置。

### 托管语言的 Safepoint 与屏障税为何无法完全消除

Java 交易系统（如 LMAX Exchange、Chronicle 架构）对堆内存尤其敏感，原因不只是 GC 本身：

- Safepoint 停顿：即使标称低停顿的 ZGC 或 Shenandoah，也要让所有线程到达安全点才能完成根扫描或栈帧处理；未编译优化的循环或 JNI 边界线程可能延迟到达。
- 写屏障：并发标记期间，JIT 会在对象引用写入前注入屏障指令，增加指令数并打断流水线。
- 读屏障与对象头：部分收集器还需要读屏障；对象头则让每个小对象都携带额外元数据。

这些机制的目标是正确性，不是确定性。只要热路径上存在托管对象，停顿就只能被缩短，不能被彻底排除。

---

## §2 预分配与大页锁定如何在冷启动期消除缺页

零 GC 的第一条动作发生在系统启动时：一次性申请并锁定运行期需要的全部内存，让热路径不再触发 `brk`、`mmap` 或缺页。

### `mlockall` 为何必须与预分配一起使用

即使物理内存已经分配，内存压力下内核仍可能把不活跃匿名页换出。撮合系统一旦发生换入，就会引入磁盘 I/O 级别的停顿。

因此交易进程启动时必须调用 `mlockall(MCL_CURRENT | MCL_FUTURE)`，把当前与未来映射都锁定在物理内存中：

```c
#include <sys/mman.h>
#include <stdio.h>
#include <stdlib.h>

void lock_process_memory() {
    // 不变量：当前与未来映射都必须常驻物理内存，热路径不得触发换页
    if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0) {
        perror("mlockall failed, run as root or check ulimit -l");
        exit(1);
    }
}
```

`mlockall` 只是阻止换出，并不保证页已经建立物理映射。下一步必须主动预踩。

### 大页预踩为何不能省略

仅 `mmap` 大页时，物理页仍在首次写入时才绑定。必须按页步长逐页写入，强制内核建立映射并预热 TLB：

```cpp
void* allocate_and_prefault_hugepages(size_t total_bytes) {
    // 不变量：一次性预留连续大页，运行期不再扩容或迁移
    void* ptr = mmap(nullptr, total_bytes,
                     PROT_READ | PROT_WRITE,
                     MAP_PRIVATE | MAP_ANONYMOUS | MAP_HUGETLB,
                     -1, 0);
    if (ptr == MAP_FAILED) {
        perror("mmap hugepage failed");
        return nullptr;
    }

    // 不变量：每个大页至少触碰一次，确保物理页在冷启动期完成绑定
    const size_t page_size = 2 * 1024 * 1024;
    char* byte_ptr = reinterpret_cast<char*>(ptr);
    for (size_t offset = 0; offset < total_bytes; offset += page_size) {
        byte_ptr[offset] = 0; // 触发物理页映射与 TLB 预热
    }

    return ptr;
}
```

进入事件循环后，热路径不得再调用 `malloc`、`free`、`new`、`delete`，也不得触发容器扩容。容量上界必须在启动时确定；无法确定时，应使用固定上限加显式拒绝，而不是让容器在盘中扩容。

---

## §3 为什么连续索引数组比指针链表更适合对象池

订单与执行回报对象每秒可能创建数百万次。既然热路径不能用堆分配，对象只能来自预分配的定长池。问题在于池的内部结构：指针链表还是连续索引数组。

```mermaid
flowchart LR
    subgraph FlatPool["连续扁平内存空间 (64 字节对齐，连续命中 L1/L2 预取器)"]
        direction LR
        Slot0["Slot 0 (已分配订单)"]
        Slot1["Slot 1 (空闲: next_free = 3)"]
        Slot2["Slot 2 (已分配订单)"]
        Slot3["Slot 3 (空闲: next_free = 4)"]
        Slot4["Slot 4 (空闲: next_free = END)"]
    end
    FreeHead["free_head 索引 = 1"] -.-> Slot1
    Slot1 -.-> Slot3
    Slot3 -.-> Slot4
```

> **图 2**：连续数组上的侵入式空闲链表——空闲槽位用自身存储下一个索引，分配后原位变为业务对象。

传统 `std::stack<Order*>` 或指针链表有两个硬件劣势。第一，空闲节点可能分散在内存各处，每次分配都要解引用离散地址，产生 L1/L2 未命中。第二，每个节点额外携带一个 8 字节指针，空间开销随对象数量线性增长。

连续索引数组把「下一个空闲槽位」存进槽位自身的前 4 个字节。空闲时它是 `uint32_t next_free`；分配后同一块内存直接作为业务对象使用。额外空间开销为零，分配与回收都是常数时间。

```cpp
#pragma once
#include <cstdint>
#include <cstddef>
#include <new>
#include <utility>
#include <stdexcept>
#include <type_traits>

template <typename T, size_t Capacity>
class FastFixedObjectPool {
    static_assert(sizeof(T) >= sizeof(uint32_t), "Element size must be at least 4 bytes for free index");

    // 不变量：同一槽位在空闲态存 next_free，在分配态存业务对象，二者互斥
    union alignas(64) Node {
        uint32_t next_free;
        alignas(alignof(T)) std::byte storage[sizeof(T)];

        Node() {}
        ~Node() {}
    };

public:
    FastFixedObjectPool() : free_head_(0), active_count_(0) {
        // 不变量：初始化后所有槽位串成一条覆盖全池的空闲链
        for (uint32_t i = 0; i < Capacity - 1; ++i) {
            nodes_[i].next_free = i + 1;
        }
        nodes_[Capacity - 1].next_free = kInvalidIndex;
    }

    ~FastFixedObjectPool() {
        // 不变量：池内对象由外部托管，析构时不隐式回收仍在使用的对象
    }

    // 不变量：禁用拷贝与移动，保证节点物理地址在整个生命周期内固定
    FastFixedObjectPool(const FastFixedObjectPool&) = delete;
    FastFixedObjectPool& operator=(const FastFixedObjectPool&) = delete;

    // 不变量：分配只推进空闲头，不扩容、不抛异常、不进入内核
    template <typename... Args>
    [[nodiscard]] T* allocate(Args&&... args) noexcept {
        if (__builtin_expect(free_head_ == kInvalidIndex, 0)) {
            return nullptr; // 热路径禁止扩容，耗尽时交由外层风控处理
        }

        uint32_t alloc_index = free_head_;
        Node& node = nodes_[alloc_index];

        // 不变量：先摘链再构造，构造失败也不会留下半分配节点
        free_head_ = node.next_free;
        ++active_count_;

        return ::new (static_cast<void*>(node.storage)) T(std::forward<Args>(args)...);
    }

    // 不变量：回收只把节点插回空闲头，不释放物理内存
    void deallocate(T* ptr) noexcept {
        if (__builtin_expect(ptr == nullptr, 0)) return;

        ptr->~T();

        // 不变量：指针必须指向本池节点，下标由节点地址反推
        Node* node_ptr = reinterpret_cast<Node*>(reinterpret_cast<std::byte*>(ptr));
        ptrdiff_t index = node_ptr - nodes_;

        node_ptr->next_free = free_head_;
        free_head_ = static_cast<uint32_t>(index);
        --active_count_;
    }

    [[nodiscard]] size_t active_count() const noexcept { return active_count_; }
    [[nodiscard]] constexpr size_t capacity() const noexcept { return Capacity; }

private:
    static constexpr uint32_t kInvalidIndex = 0xFFFFFFFF;

    Node nodes_[Capacity];
    uint32_t free_head_;
    size_t active_count_;
};
```

这个池把分配压缩成一次索引读取与一次写入，代价是容量固定、对象大小一致。对订单这类结构稳定的对象，这正是想要的约束；对尺寸变化大的消息，应改用分层定长池或环形缓冲区。

---

## §4 堆外内存为何能把反序列化分配压到接近零

在 Java/Go 构建的网关与风控系统中，对象池能减轻 GC 压力，但对象头与引用本身仍在。堆外内存（Off-Heap）把业务数据放到 JVM 堆之外，堆内只保留一个轻量游标。

### Java 对象头为何让小对象变得昂贵

在 64 位 HotSpot 开启指针压缩时，一个最简单的订单类也要携带对象头与对齐填充：

```java
// 不变量：字段布局与对齐决定对象大小，顺序不可随意调整
public class Order {
    long orderId;    // 订单 ID，8 字节
    long price;      // 价格，8 字节
    int qty;         // 数量，4 字节
    byte side;       // 买卖方向，1 字节
}
```

| 组成 | 典型大小 | 说明 |
| --- | --- | --- |
| Mark Word | 8 字节 | 锁状态、哈希码、GC 分代信息 |
| Klass Word | 4 字节 | 指向类元数据的压缩指针 |
| 业务字段 | 21 字节 | `long + long + int + byte` |
| 对齐填充 | 7 字节 | 把 33 字节补齐到 8 字节对象对齐 |
| 对象总大小 | 约 40 字节 | 有效载荷占比不到一半 |

> **表 1**：一个四字段订单对象的堆内布局——对象头与对齐填充把小对象的有效载荷占比压低，缓存能容纳的订单数随之减少。具体大小随 JVM 实现与字段重排策略变化。

对象头本身不是浪费，它支撑锁、哈希与垃圾回收。但在每秒数百万次创建的场景里，它会让缓存行承载的有效订单数下降，GC 扫描的引用图也随之变大。

### 享元游标如何直接读写裸内存

堆外方案不再持有数百万个 Java 引用，而是让一个游标对象绑定到某段物理地址，按固定偏移读写字段：

```mermaid
flowchart LR
    subgraph JVMHeap["JVM 堆内 (仅 1 个单例游标对象)"]
        Cursor["OrderFlyweight 实例 (orderId, price, qty Getter/Setter)"]
    end

    subgraph OffHeapNative["堆外连续物理内存 (直接网络接收到的原始二进制字节)"]
        direction LR
        P1["Order 0 (24B)"] --- P2["Order 1 (24B)"] --- P3["Order 2 (24B)"] --- P4["..."]
    end

    Cursor -. "通过 address 偏移直接读写裸内存" .-> P2
```

> **图 3**：堆外享元模式——堆内只保留一个游标，业务记录以定长二进制形式连续存放，游标按偏移直接访问。

```java
import sun.misc.Unsafe;
import java.lang.reflect.Field;

public class OffHeapOrderFlyweight {
    private static final Unsafe UNSAFE;
    // 不变量：字段偏移与堆外记录布局一一对应，变更布局必须同步修改
    private static final long ORDER_ID_OFFSET = 0;
    private static final long PRICE_OFFSET    = 8;
    private static final long QTY_OFFSET      = 16;
    private static final long SIDE_OFFSET     = 20;
    public static final int RECORD_SIZE       = 24;

    static {
        try {
            Field f = Unsafe.class.getDeclaredField("theUnsafe");
            f.setAccessible(true);
            UNSAFE = (Unsafe) f.get(null);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private long baseAddress;

    // 不变量：绑定只保存裸地址，不创建任何 Java 对象
    public void bind(long memoryAddress) {
        this.baseAddress = memoryAddress;
    }

    public long getOrderId() {
        return UNSAFE.getLong(baseAddress + ORDER_ID_OFFSET);
    }

    public void setOrderId(long orderId) {
        UNSAFE.putLong(baseAddress + ORDER_ID_OFFSET, orderId);
    }

    public long getPrice() {
        return UNSAFE.getLong(baseAddress + PRICE_OFFSET);
    }

    public void setPrice(long price) {
        UNSAFE.putLong(baseAddress + PRICE_OFFSET, price);
    }

    public int getQty() {
        return UNSAFE.getInt(baseAddress + QTY_OFFSET);
    }

    public void setQty(int qty) {
        UNSAFE.putInt(baseAddress + QTY_OFFSET, qty);
    }
}
```

把网卡 DMA 收到的报文直接映射到 `baseAddress` 后，应用无需 JSON、Protobuf 或 Java 反序列化生成中间对象。省掉的是对象分配与拷贝，不是字段解析本身；具体收益取决于报文格式与访问模式。

---

## §5 逃逸分析如何把局部变量悄悄推回堆上

即使建立了对象池与堆外内存，编译器仍可能把局部变量推回堆。Java C2 与 Go 编译器的逃逸分析会追踪引用的动态作用域：

- GlobalEscape：对象被存入全局静态变量，或被外部长期持有；
- ArgEscape：对象作为参数传给未知方法，方法内可能发生引用泄漏；
- NoEscape：对象作用域完全封闭在当前调用栈内。

只有判定为 NoEscape，JIT 才会执行标量替换，把字段拆到寄存器或栈帧上，函数返回时随栈指针弹出。任何一次逃逸都会让对象重新落到堆上。

在撮合与网关代码中，需要长期执行以下规则：

| 序号 | 危险编码陷阱 | 物理开销根源 | 零分配改造方案 |
| :--- | :--- | :--- | :--- |
| **1** | 方法返回新建对象实例 | 逃出当前栈帧，强制在堆上分配 | 改为参数传入预分配上下文，原地修改 |
| **2** | 闭包捕获外部变量 | 运行时隐式实例化闭包捕获对象 | 避免动态 Lambda，改用静态函数指针或预置函数对象 |
| **3** | 接口装箱 | 值类型赋给 `any` 或接口导致元数据装箱 | 使用具象泛型参数或原生数值类型 |
| **4** | 动态字符串拼接 | 内部构建 `StringBuilder` 并多次扩容 | 预分配定长字节数组，原地格式化 |
| **5** | 容器动态追加 | 容量超限触发倍增分配与整体拷贝 | 初始化时显式 `reserve(N)`，超限即报警 |
| **6** | 热路径抛异常 | 遍历线程栈分配 `StackTraceElement` 数组 | 改用预定义错误码，异常只用于启动期 |
| **7** | 日志直接打印对象 | 触发 `toString()` 与格式化缓冲区分配 | 使用二进制环形日志，异步落盘 |
| **8** | 集合迭代使用 `foreach` | 隐式实例化迭代器对象 | 改用基础数组与下标循环 |
| **9** | 热路径调用 `ThreadLocal.get()` | 散列查找与弱引用扫描 | 预分配绑核线程上下文，显式传递 |
| **10** | 结构体跨缓存行 | 字段跨越 64 字节边界，触发双倍总线事务 | 按字段大小降序重排，或显式 `alignas(64)` |

> **表 2**：十条零分配编码规则——每条都对应一种会被编译器或运行时隐式触发的堆分配。

这张表不是风格建议。每一条都对应可观测的分配点；要验证是否真的零分配，需要用 JFR、`-XX:+PrintGC` 或 Go 的 `testing.AllocsPerRun` 在目标负载下复测。

---

## §6 延迟数字只在同机同负载下才可比

公开资料里常见「malloc 几十纳秒、GC 停顿几十毫秒」之类的对比，但这些数字高度依赖 CPU、内核、分配器版本、堆大小与线程数。下表只用于说明差异方向，不是本机可复现基准。

| 分配模型与策略 | P50 | P99 | P99.9 | P99.99 长尾 |
| :--- | :--- | :--- | :--- | :--- |
| 标准 glibc `malloc` / `free` | 数十纳秒 | 百纳秒级 | 亚微秒至微秒级 | 微秒级 |
| Java 17 G1GC（100MB 堆） | 数十纳秒 | 数百纳秒 | 微秒级 | 毫秒级 STW |
| FastFixedObjectPool（本文 C++20） | 个位数纳秒 | 个位数纳秒 | 十纳秒以内 | 十纳秒以内 |
| Off-Heap 直接指针重映射 | 个位数纳秒 | 个位数纳秒 | 十纳秒以内 | 十纳秒以内 |

> **表 3**：不同分配策略的延迟量级对照——数字为公开资料常见区间与示例估算，真实值必须在目标机器用相同负载重测。

```mermaid
flowchart LR
    subgraph StandardGC["传统堆与 GC 延迟抖动 (对数坐标)"]
        S1["P50: 数十纳秒"] --> S2["P99: 数百纳秒"]
        S2 --> S3["P99.99: 微秒级至毫秒级 (长尾尖刺)"]
    end

    subgraph ZeroGCEng["零 GC 内存工程确定性"]
        Z1["P50: 个位数纳秒"] --> Z2["P99: 个位数纳秒"]
        Z2 --> Z3["P99.99: 十纳秒以内 (分布平直)"]
    end
```

> **图 4**：传统堆与零 GC 工程的尾延迟分布示意——差异主要出现在 P99.99 之后，而不是平均值。

读这张表要注意三点：

1. 平均值没有意义。标准 `malloc` 的 P50 可能只有几十纳秒，但 P99.99 会被分箱重排、锁竞争与缺页拉高几个数量级。
2. 固定池把长尾压平的前提是容量足够。池耗尽后返回 `nullptr` 并触发拒绝，是设计内的行为；若在热路径扩容，长尾会立刻回来。
3. 缓存命中率不能凭经验引用。连续数组有利于预取，但实际命中率取决于对象大小、访问模式与 L2/L3 容量，需用 `perf` 在目标机器测量。

---

## 总结与重点回溯

零 GC 内存工程不是单点技巧，而是一条贯穿生命周期的约束链：启动期用大页与 `mlockall` 消除缺页与换页，架构期用连续索引数组消除指针追踪，编码期用零分配规则约束编译器，跨语言边界则用堆外裸内存消除对象头与反序列化。

这些手段的共同点是把不确定性前移。代价是容量必须预估、内存必须独占、错误必须显式处理；收益是热路径上不再出现无法解释的微秒级尖刺。

| 核心工程判据 | 成立前提 / 失效边界 | 正文位置 | 支撑图表 / 证据编号 |
| --- | --- | --- | --- |
| 热路径堆分配是尾延迟的主要来源 | 分配器与 GC 实现相关；无分配路径可消除该来源 | §1 | 图 1 |
| `mlockall` 只防换出，不建立物理映射 | 必须配合预踩；权限不足时调用失败 | §2 | `mlockall` 代码 |
| 大页预分配把缺页成本移到冷启动 | 需要连续物理内存与容量上界；碎片化时可能失败 | §2 | 大页预踩代码 |
| 连续索引数组优于指针链表 | 对象定长且容量可预估；变长消息需分层池或环形缓冲 | §3 | 图 2、对象池代码 |
| 堆外内存消除对象头与反序列化分配 | 需自行管理生命周期与边界检查；布局变更必须同步偏移 | §4 | 图 3、表 1、Unsafe 代码 |
| 逃逸分析会把逃逸对象推回堆 | 标量替换只对 NoEscape 生效；需用 JFR/AllocsPerRun 复核 | §5 | 表 2 |
| 延迟数字只能在同机同负载下比较 | 跨机器、跨版本的绝对值不可直接引用 | §6 | 表 3、图 4 |

> **表 4**：零 GC 内存工程的七条判据与失效边界——任何一条前提不成立，固定池或堆外方案都可能退化为新的抖动源。

## 参考资料

- Shipilëv, A. (2014). The JVM Anatomy Park: Memory Barriers and Safe Publication.
- Chronicle Software: Low Latency Java Architecture & Chronicle Queue: <https://chronicle.software/>
- Real Logic Agrona: High performance data structures and utility methods for Java: <https://github.com/real-logic/agrona>
- 站内关联：[Redis 集合三种编码：从 intset 到 hashtable 的内存跳跃实测](/writing/redis-intset-encoding-memory)

import { getPostPillarId, PILLARS, type PillarId } from "@/lib/content/taxonomy";
import type { ArticleSpiritContext, SpiritId, SpiritProfile } from "./types";

export const SPIRIT_ORDER: SpiritId[] = [
  "chrono-papillon",
  "kitsune",
  "aurelia",
  "owl",
  "axolotl",
  "koi",
];

export const SPIRIT_PROFILES: Record<SpiritId, SpiritProfile> = {
  "chrono-papillon": {
    id: "chrono-papillon",
    name: "钛金时钟灵蝶",
    title: "精密发条时序之灵",
    nameEn: "Chrono Papillon",
    pillarId: "architecture-practice",
    domainLabel: PILLARS["architecture-practice"].name,
    kinematicsTag: "双轴差动擒纵齿轮箱 · 钛金肋脉光子羽翼 · 3D 动力学倾斜滚转",
    temperament: "精密 · 优雅 · 分毫不差",
    lore: "诞生于接口契约、单调时钟与精确时序推演之中的机械灵蝶。背负微米级差动擒纵齿轮组，随着双层钛金骨架与光子透光羽翼的高频舒展，将杂乱无序的逻辑严密咬合进整齐划一的因果律中。",
    anatomyNotes: [
      "双轴差动擒纵齿轮箱，齿轮转速与拍翼频率以 2:1 齿数比精密同步",
      "前翅与后翅分层独立铰链铰接，下冲程翼攻角微屈，上羽化行程受阻后掠",
      "背部内嵌自旋聚能光子星核，翅尖拍动时向后甩出随重力飘落的星尘微粒",
    ],
    signatureColors: {
      primary: "#f59e0b",
      secondary: "#38bdf8",
      glow: "rgba(245, 158, 11, 0.28)",
      eye: "#38bdf8",
    },
    idleWhispers: [
      "差动齿轮咬合平顺，当前架构契约精准无时钟漂移。",
      "双翼已调整至迎风攻角，静静陪你校准逻辑时序。",
      "越精密的系统，越需要简洁清晰的齿轮间隙。",
    ],
    petWhispers: [
      "齿轮箱发出清脆的咔嗒微颤，双翼轻轻收拢任你抚摸 ✦",
      "触角微米级传感器捕捉到抚摸信号，光子核心亮起柔和微光。",
      "机械律动与你的思维同频，轻摇两下钛金触角 ✦",
    ],
    feedWhispers: [
      "擒纵机构吸入高纯度能量晶核！背部齿轮组转速瞬间加倍 ✦",
      "光子晶格完全充盈，双翼折射出炫目钛金高光！",
    ],
    celebrateWhisper: "全篇时序逻辑完满闭环！灵蝶为你展开满幅机械双翼 ✦",
  },

  kitsune: {
    id: "kitsune",
    name: "玄墨三尾狐",
    title: "架构边界守望灵",
    nameEn: "Calligraphy Kitsune",
    pillarId: "architecture-practice",
    domainLabel: PILLARS["architecture-practice"].name,
    kinematicsTag: "3× Verlet 柔体墨尾 · 双耳独立阻尼振子 · 侧倾凝视",
    temperament: "敏锐 · 灵巧 · 喜净恶冗",
    lore: "栖息于接口契约与模块边界之间的墨灵幼狐。三条由 Verlet 质点链驱动的流云灵尾如同饱蘸松烟的兼毫，在游走时会随页面滚动气流舒展，替阅读者拂去过度抽象的迷雾。",
    anatomyNotes: [
      "三条独立相位差 Verlet 柔体长尾，末端带流光焰尖与曲率渐隐",
      "双耳二阶弹簧阻尼跟随，转头或受惊时产生非对称抖耳微动作",
      "视线平滑锁定光标，悬停抚摸时眯起弯月狐眼并发出星纹共鸣",
    ],
    signatureColors: {
      primary: "#e11d48",
      secondary: "#f59e0b",
      glow: "rgba(225, 29, 72, 0.24)",
      eye: "#fb7185",
    },
    idleWhispers: [
      "好的架构从划清边界开始，我替你守着页边。",
      "三尾顺着风向理顺了，这一节逻辑很清爽。",
      "复杂的抽象往往藏在不起眼的耦合里。",
    ],
    petWhispers: [
      "唔……耳朵很痒，但允许你再摸一下 ✦",
      "收到摸头！灵尾给你画一道顺滑的弧线。",
      "精神饱满，继续往下拆解问题吧。",
    ],
    feedWhispers: [
      "咔嚓！这颗星芒晶块比零分配切片还脆 ✦",
      "算力补充完毕，尾巴都亮起来了！",
    ],
    celebrateWhisper: "全篇读完啦！边界清晰，三尾为你绽放星火 ✦",
  },

  aurelia: {
    id: "aurelia",
    name: "浮光星核水母",
    title: "智能体与注意力之灵",
    nameEn: "Nebula Aurelia",
    pillarId: "ai-systems",
    domainLabel: PILLARS["ai-systems"].name,
    kinematicsTag: "双层谐波呼吸伞盖 · 注意力星核轨道 · 8× 丝带触须",
    temperament: "空灵 · 脉冲 · 高维共鸣",
    lore: "诞生于高维潜空间与 KV Cache 分页星海的半透明浮游灵体。双层琉璃伞盖随余弦节律收缩喷射推进，内嵌一颗多头注意力星核，八条柔体丝带触须可沿运动轨迹传导流式脉冲。",
    anatomyNotes: [
      "双层半透明贝塞尔流体伞盖，按喷射推进周期产生收缩与裙边舒展",
      "内腔悬浮三轴旋转星核，投喂或点击时向八条触须广播神经光脉冲",
      "8 条长短交错 Verlet 丝带触须 + 4 条褶皱口腕，零僵硬流体拖曳",
    ],
    signatureColors: {
      primary: "#7c3aed",
      secondary: "#06b6d4",
      glow: "rgba(124, 58, 237, 0.26)",
      eye: "#38bdf8",
    },
    idleWhispers: [
      "注意力星核已对齐上下文，正在静静陪你推演。",
      "KV 缓存水位很平稳，慢慢读不急。",
      "每一次呼吸都是一轮新的前向推理脉冲。",
    ],
    petWhispers: [
      "伞盖软软地弹了一下，向所有触须广播开心信号 ✦",
      "星核温度微升，与你的思绪同频共振。",
      "别戳太猛呀，流式 Token 要溢出来啦 ✦",
    ],
    feedWhispers: [
      "星芒吸入内腔！八条触须同步点亮 ✦",
      "高密度上下文晶块，好吃！",
    ],
    celebrateWhisper: "推理抵达 EOS 终点！星核为你亮起满格光谱 ✦",
  },

  owl: {
    id: "owl",
    name: "星冕共识灵鸮",
    title: "分布式时序裁决者",
    nameEn: "Quorum Astral Owl",
    pillarId: "distributed-systems",
    domainLabel: PILLARS["distributed-systems"].name,
    kinematicsTag: "3D 共识星环轨道 · 羽翼展收动力学 · 22° 歪头审视",
    temperament: "沉稳 · 睿智 · 多数派守夜",
    lore: "守望分布式集群长夜的琉璃雪鸮。头顶悬浮三颗代表 Raft 多数派 Quorum 的共生星辰，在飞行时展开层叠飞羽滑翔，驻留页边时收拢双翼并歪头凝视，任何脑裂与时钟漂移都逃不过它的金色瞳仁。",
    anatomyNotes: [
      "头顶三维透视椭圆轨道运行 3 颗 Quorum 共识星粒，实时传递心跳弧光",
      "飞翔态与栖息态双模态羽翼解算：巡航时正弦拍翼滑翔，停驻时收羽端坐",
      "超大双层琉璃猫头鹰圆瞳，具备好奇歪头（±22°）与羽毛呼吸起伏",
    ],
    signatureColors: {
      primary: "#2563eb",
      secondary: "#eab308",
      glow: "rgba(37, 99, 235, 0.24)",
      eye: "#facc15",
    },
    idleWhispers: [
      "头顶三颗星环心跳正常，当前阅读任期 Term 稳定。",
      "状态机日志已对齐，我在旁为你守夜。",
      "分布式没有全局时钟，但有我陪你校对因果。",
    ],
    petWhispers: [
      "咕呜……羽毛蓬松度 +1，达成快乐多数派决议 ✦",
      "歪头看你一眼，把这次抚摸写入持久化日志。",
      "乖巧收拢翅膀，不挡你的视线。",
    ],
    feedWhispers: [
      "精准捕获晶块！Quorum 星环全票提交 ✦",
      "能量已同步至所有副本节点！",
    ],
    celebrateWhisper: "全文 Commit 成功！三颗共识星冕为你加冕 ✦",
  },

  axolotl: {
    id: "axolotl",
    name: "星渊六羽龙螈",
    title: "内核深渊潜行兽",
    nameEn: "Aether Axolotl",
    pillarId: "kernel-performance",
    domainLabel: PILLARS["kernel-performance"].name,
    kinematicsTag: "16 节样条脊椎 · 四足二段反向运动学 (IK) · 六羽外鳃",
    temperament: "好奇 · 迅捷 · 零拷贝贴地潜行",
    lore: "游弋于 Linux 内核调用栈与 eBPF 环形缓冲区深处的仿生灵兽。浑身由 16 节连续平滑样条曲线塑形，两侧六簇流光羽鳃随水流微颤，四只小爪通过二段反向运动学（IK）精准交替落脚，踏出一圈圈微秒级采样涟漪。",
    anatomyNotes: [
      "16 节平滑闭合样条躯干 + 半透明背鳍薄翼，急转弯亦无任何折角",
      "四肢实时解算 2-Bone 反向运动学对角小跑（Diagonal Trot），落爪激发涟漪",
      "头部两侧 6 簇羽毛状外鳃带二阶流体滞后摆动，背脊镶嵌生物发光节律点",
    ],
    signatureColors: {
      primary: "#059669",
      secondary: "#14b8a6",
      glow: "rgba(5, 150, 105, 0.24)",
      eye: "#34d399",
    },
    idleWhispers: [
      "eBPF 探针已就位，四只小爪正贴着页边零开销巡逻。",
      "外鳃感知到这里的系统调用路径非常干净。",
      "没有锁竞争，也没有脏页抖动，安心精读吧。",
    ],
    petWhispers: [
      "六簇羽鳃开心地晃了晃，给你吐个环形缓冲泡泡 ✦",
      "肚皮很软，IK 小爪子乖巧踩了踩水。",
      "内核态心情指数拉满！",
    ],
    feedWhispers: [
      "嗷呜！以纳秒级延迟一口咬住星芒晶块 ✦",
      "吞吐量飙升，尾巴摇成正弦波！",
    ],
    celebrateWhisper: "直抵系统最底层！六羽龙螈为你踏出满屏星纹涟漪 ✦",
  },

  koi: {
    id: "koi",
    name: "幻海流纱锦鲤",
    title: "云网层流巡航灵",
    nameEn: "Laminar Veil Koi",
    pillarId: "network-iot",
    domainLabel: PILLARS["network-iot"].name,
    kinematicsTag: "正弦行波推进脊椎 · 双翼流纱胸鳍 · 燕尾双绸带",
    temperament: "优雅 · 顺滑 · 乘风破浪",
    lore: "将整座博客视作澄澈水境的幻海灵鲤。遵循 BBR 匀速发包般的层流美学，在文字留白间以行波姿态无声巡游；一对宽大半透明蝴蝶胸鳍随转向轻柔划水，分叉的长纱燕尾在页面滚动时曳出星辰气泡。",
    anatomyNotes: [
      "15 节流体行波（Traveling Wave）脊椎推进，游速与摆尾振幅动态耦合",
      "半透明渐变蝴蝶双胸鳍带鳍条纹理，悬停时轻柔扇动维持浮力",
      "分叉长纱燕尾由双路 Verlet 柔体绸带构成，嘴角垂落两根灵动龙须",
    ],
    signatureColors: {
      primary: "#d97706",
      secondary: "#0ea5e9",
      glow: "rgba(217, 119, 6, 0.24)",
      eye: "#38bdf8",
    },
    idleWhispers: [
      "当前页面层流顺畅，无排队延迟也无反压拥塞。",
      "顺着你的阅读节奏匀速划水陪航中。",
      "长纱尾鳍刚刚拂过一段很精彩的协议设计。",
    ],
    petWhispers: [
      "吐出一串晶莹的 ACK 确认气泡，龙须蹭了蹭你的指尖 ✦",
      "流纱胸鳍轻轻舒展，水波温柔荡开。",
      "收到抚摸信号，RTT 往返幸福感 0.1ms！",
    ],
    feedWhispers: [
      "跃出水面衔住星屑，溅起一圈鎏金水花 ✦",
      "窗口配额充沛，游得更欢快了！",
    ],
    celebrateWhisper: "端到端全链路贯通！流纱锦鲤为你跃过龙门 ✦",
  },
};

export const PILLAR_TO_SPIRIT: Record<PillarId, SpiritId> = {
  "architecture-practice": "chrono-papillon",
  "ai-systems": "aurelia",
  "distributed-systems": "owl",
  "kernel-performance": "axolotl",
  "network-iot": "koi",
  "template-library": "aurelia",
};

export function getSpiritByPillar(pillarId: PillarId): SpiritProfile {
  return SPIRIT_PROFILES[PILLAR_TO_SPIRIT[pillarId]];
}

/**
 * 根据每篇博客的 slug / title / series / tags 智能匹配契约灵宠，并生成专属文章共鸣语
 */
export function matchSpiritForArticle(input: {
  slug: string;
  title: string;
  series?: string;
  tags?: string[];
}): ArticleSpiritContext {
  const tags = input.tags ?? [];
  const pillarId = getPostPillarId(input.slug, input.series, tags);
  const combined = `${input.slug} ${input.title} ${input.series ?? ""} ${tags.join(" ")}`.toLowerCase();

  let matchedSpiritId = PILLAR_TO_SPIRIT[pillarId];
  if (pillarId === "architecture-practice") {
    if (/go|goroutine|channel|hchan|runtime/.test(combined)) {
      matchedSpiritId = "kitsune";
    } else {
      matchedSpiritId = "chrono-papillon";
    }
  }
  const spirit = SPIRIT_PROFILES[matchedSpiritId];

  let resonanceReason = `与「${spirit.domainLabel}」领域产生灵脉共鸣`;
  let resonanceWhisper = spirit.idleWhispers[0]!;

  if (matchedSpiritId === "chrono-papillon") {
    if (/design|refactor|boundary|architecture|契约|模块|重构/.test(combined)) {
      resonanceReason = "感知到架构契约与模块设计边界";
      resonanceWhisper = "差动擒纵齿轮箱精密运转，时钟灵蝶陪你梳理高内聚设计 ✦";
    } else if (/clock|time|monotonic|时钟|时序/.test(combined)) {
      resonanceReason = "感知到单调时钟与精确时序因果";
      resonanceWhisper = "微米级发条平稳释放，灵蝶双翼为你校准系统因果时序 ✦";
    } else {
      resonanceReason = "感知到优雅的系统抽象与清晰边界";
      resonanceWhisper = "齿轮严丝合缝，钛金灵蝶在架构留白处为你驻足 ✦";
    }
  } else if (matchedSpiritId === "aurelia") {
    if (/paged-attention|kv-cache|vllm|显存/.test(combined)) {
      resonanceReason = "感知到 KV Cache 与显存分页拓扑";
      resonanceWhisper = "KV 页表已映射完毕，星核水母正陪你潜入显存星海 ✦";
    } else if (/agent|mcp|a2a|智能体/.test(combined)) {
      resonanceReason = "感知到自主智能体状态机与工具编排";
      resonanceWhisper = "多智能体神经脉冲已连通，八条触须正在感知执行边界 ✦";
    } else if (/gateway|网关|rag|评测/.test(combined)) {
      resonanceReason = "感知到大模型网关与推理链路";
      resonanceWhisper = "Token 流控平稳，注意力星核正在与你同频呼吸 ✦";
    }
  } else if (matchedSpiritId === "owl") {
    if (/raft|paxos|consensus|共识|脑裂|clock|时钟|spanner/.test(combined)) {
      resonanceReason = "感知到分布式共识与因果时序脉搏";
      resonanceWhisper = "头顶三颗 Quorum 星环已达成多数派共识，绝无脑裂 ✦";
    } else if (/postgres|redis|mysql|lsm|btree|数据库|存储|nvme/.test(combined)) {
      resonanceReason = "感知到存储引擎与持久化事务日志";
      resonanceWhisper = "WAL 顺序写已稳稳落盘，灵鸮替你守护每一页数据块 ✦";
    } else if (/mq|kafka|消息|韧性|混沌|cache|缓存/.test(combined)) {
      resonanceReason = "感知到高可用容错与并发一致性裁决";
      resonanceWhisper = "版本号栅栏已立好，歪头陪你审视每一处并发时序空洞 ✦";
    }
  } else if (matchedSpiritId === "axolotl") {
    if (/ebpf|xdp|bpf/.test(combined)) {
      resonanceReason = "感知到 eBPF 内核态探针与字节码沙箱";
      resonanceWhisper = "已通过验证器挂载至内核钩子，六羽龙螈贴地零开销伴读 ✦";
    } else if (/gpu|cuda|triton|算子|hft|低延迟/.test(combined)) {
      resonanceReason = "感知到极致低延迟与硬件算力脉动";
      resonanceWhisper = "纳秒级步态已对齐缓存行，小爪子绝不触发伪共享 ✦";
    } else {
      resonanceReason = "感知到 Linux 内核调度与内存原语";
      resonanceWhisper = "潜入内核调用栈深处，踏出微秒级环形缓冲涟漪陪你精读 ✦";
    }
  } else if (matchedSpiritId === "koi") {
    if (/sse|backpressure|反压|stream|流式|bbr|tc|tcp/.test(combined)) {
      resonanceReason = "感知到流控反压与拥塞调度水线";
      resonanceWhisper = "高低水位线一切正常，流纱锦鲤顺着匀速字节流陪你巡航 ✦";
    } else if (/iot|yang|netdev|bgp|设备|网关|cdn/.test(combined)) {
      resonanceReason = "感知到云网协同与边缘协议脉络";
      resonanceWhisper = "跨洋链路畅通无丢包，燕尾曳着星光气泡陪你游完全篇 ✦";
    }
  } else if (matchedSpiritId === "kitsune") {
    if (/go|goroutine|channel|hchan|runtime/.test(combined)) {
      resonanceReason = "感知到 Go 运行时并发与语言边界";
      resonanceWhisper = "GMP 调度井然有序，三尾灵狐替你嗅出每一处逃逸与泄漏 ✦";
    } else if (/k8s|kubernetes|operator|controller/.test(combined)) {
      resonanceReason = "感知到声明式控制循环与调谐边界";
      resonanceWhisper = "Reconcile 调谐收敛中，三尾轻拂帮你理清控制器契约 ✦";
    } else {
      resonanceReason = "感知到系统架构演进与工程边界推演";
      resonanceWhisper = "先理解问题再选工具，玄墨三尾狐在留白处陪你推演架构 ✦";
    }
  }

  return {
    slug: input.slug,
    title: input.title,
    pillarId,
    series: input.series,
    tags,
    matchedSpiritId,
    resonanceReason,
    resonanceWhisper,
  };
}

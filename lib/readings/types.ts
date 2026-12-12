export const READING_TOPIC_IDS = ["go", "infra", "distributed", "ai"] as const;

export type ReadingTopicId = (typeof READING_TOPIC_IDS)[number];

export type ReadingTopicConfig = {
  id: ReadingTopicId;
  name: string;
  nameEn: string;
  blurb: string;
};

export const READING_TOPICS: readonly ReadingTopicConfig[] = [
  {
    id: "go",
    name: "Go 运行时与并发",
    nameEn: "Go Runtime & Concurrency",
    blurb: "调度、GC、内存模型与并发原语：理解 goroutine 如何被放到 CPU 上，以及共享状态在什么条件下才是安全的。",
  },
  {
    id: "infra",
    name: "基础设施",
    nameEn: "Infrastructure",
    blurb: "部署、可观测性与平台工程：让服务在真实环境里稳定运行，而不是只在演示环境里跑通。",
  },
  {
    id: "distributed",
    name: "分布式系统",
    nameEn: "Distributed Systems",
    blurb: "共识、复制与故障模型：把状态放到多台机器上，仍然能说清楚它在什么情况下可信。",
  },
  {
    id: "ai",
    name: "AI 与 LLM 工程",
    nameEn: "AI & LLM Engineering",
    blurb: "推理、上下文与 Agent 工程：理解模型系统的成本、延迟与边界，而不是只追新框架。",
  },
];

export const READING_LEVELS = ["必读", "进阶", "延伸"] as const;

export type ReadingLevel = (typeof READING_LEVELS)[number];

export const READING_LEVEL_RANK: Record<ReadingLevel, number> = {
  必读: 0,
  进阶: 1,
  延伸: 2,
};

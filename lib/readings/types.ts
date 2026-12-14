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

export const READING_SOURCE_IDS = [
  "go-official",
  "hn-picks",
  "engineering-blogs",
  "awesome-distributed-systems",
  "awesome-llm",
] as const;

export type ReadingSourceId = (typeof READING_SOURCE_IDS)[number];

export type ReadingSourceConfig = {
  id: ReadingSourceId;
  name: string;
  nameEn: string;
  tabLabel: string;
  kind: string;
  blurb: string;
  url: string;
};

export const READING_SOURCES: readonly ReadingSourceConfig[] = [
  {
    id: "go-official",
    name: "Go 官方",
    nameEn: "Go Official",
    tabLabel: "Go 官方",
    kind: "官方博客与规范",
    blurb:
      "Go 团队自己的博客、语言规范与 GC 指南。语言语义、运行时行为和工具链的第一手解释，优先级高于二手转述。",
    url: "https://go.dev/blog/",
  },
  {
    id: "hn-picks",
    name: "Hacker News 精选",
    nameEn: "Hacker News Picks",
    tabLabel: "HN 精选",
    kind: "社区高分讨论",
    blurb:
      "从 Hacker News 与 Lobsters 高分讨论里筛出的长文，Go 运行时之外也收分布式存储、LLM 推理这类把系统假设讲透的文章。热度只是入口，能不能把机制说清楚，才是留下的理由。",
    url: "https://news.ycombinator.com/",
  },
  {
    id: "engineering-blogs",
    name: "工程博客精选",
    nameEn: "Engineering Blogs",
    tabLabel: "工程博客",
    kind: "GitHub 精选仓库",
    blurb:
      "从 kilimchoi/engineering-blogs 索引里挑出的公司工程博客：代理替换、在线数据迁移、消息与代码存储，都是生产系统里真实发生过的取舍。",
    url: "https://github.com/kilimchoi/engineering-blogs",
  },
  {
    id: "awesome-distributed-systems",
    name: "分布式系统经典",
    nameEn: "Distributed Systems Classics",
    tabLabel: "分布式",
    kind: "GitHub 精选仓库",
    blurb:
      "从 theanalyst/awesome-distributed-systems 选出的三篇原典：因果时钟、拜占庭故障与 Raft 共识，分别回答“先后”“说谎”和“一致”三个问题。",
    url: "https://github.com/theanalyst/awesome-distributed-systems",
  },
  {
    id: "awesome-llm",
    name: "LLM 论文精选",
    nameEn: "LLM Papers",
    tabLabel: "LLM 论文",
    kind: "GitHub 精选仓库",
    blurb:
      "从 Hannibal046/Awesome-LLM 的训练与推理清单里选出的三篇：显存优化、选择性状态空间与推理强化学习，对应大模型工程的三个不同瓶颈。",
    url: "https://github.com/Hannibal046/Awesome-LLM",
  },
];

export const READING_LEVELS = ["必读", "进阶", "延伸"] as const;

export type ReadingLevel = (typeof READING_LEVELS)[number];

export const READING_LEVEL_RANK: Record<ReadingLevel, number> = {
  必读: 0,
  进阶: 1,
  延伸: 2,
};

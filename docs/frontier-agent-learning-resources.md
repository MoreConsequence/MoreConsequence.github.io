# 前沿 AI Agent 与系统工程学习网站与知识库雷达

> 用于持续挖掘前沿 Agent 架构选题、交互式可视化灵感与跨框架对比素材（同步沉淀于 Obsidian `Agent-Brain/10-技术趋势与前沿雷达/`）。

## 1. 交互式可视化与底层直觉网站

| 站点 / 项目 | 核心领域 | 学习价值与借鉴点 | 地址 |
| --- | --- | --- | --- |
| **LLM Visualization** (Brendan Bycroft) | Transformer 推理 3D 可视化 | 逐层步进 Tokenization、Embedding、QKV 注意力计算流程 | https://bbycroft.net/llm |
| **Transformer Explainer** (Polo Club) | 浏览器内实时 GPT 推理沙箱 | 基于 ONNX Runtime + nanoGPT 实时观察隐层维度与 Attention Head | https://poloclub.github.io/transformer-explainer/ |
| **samwho.dev** (Sam Rose) | 内存分配、一致性、数据结构 | 嵌入式交互动画驱动的底层系统长文 | https://samwho.dev |
| **Bartosz Ciechanowski** | 物理硬件与计算机底层 | 单主题交互仿真长文标杆 | https://ciechanow.ski |
| **Sasha Rush GPU Puzzles** | CUDA / GPU 并行与内存层级 | 关卡制 GPU Kernel 编程题库 | https://github.com/srush/GPU-Puzzles |

## 2. 前沿 AI Agent / Harness Engineering 工程体系

| 站点 / 课程 / 规范 | 核心领域 | 核心工程价值 | 地址 |
| --- | --- | --- | --- |
| **Anthropic — Building Effective Agents** | Workflow vs Agent 架构范式 | 确定性 Workflow 与自主 Agent 循环边界、Orchestrator-Workers 模式 | https://www.anthropic.com/research/building-effective-agents |
| **Claude Cookbooks** | 工具调用、路由、多模态 Agent | 可运行 Notebook 工程模式与提示词/工具契约模板 | https://github.com/anthropics/claude-cookbooks |
| **Martin Fowler — Context & Harness Engineering** | Coding Agent 反馈环与 `AGENTS.md` | `Agent = Model + Harness`、渐进披露、Why/How 双环 | https://martinfowler.com/ |
| **UC Berkeley RDI — Agentic AI / LLM Agents MOOC** | 推理、DSPy、多 Agent 协同与安全 | 学术与工业界一线研究者公开课 | https://agenticai-learning.org/ |
| **Hugging Face AI Agents Course** | `smolagents` / LangGraph / LlamaIndex | 从零构建、评测与部署 Agent 的免费实战课程 | https://huggingface.co/learn/agents-course |
| **Modern AI Guide** (`tonyx1998`) | 推理优化、Evals、沙箱执行 | 开源 AI 工程栈路线图 | https://github.com/tonyx1998/modern-ai-guide |

## 3. Coding Agent 基准评测与开源参考实现

| 项目 / 基准 | 核心领域 | 可对比维度 | 地址 |
| --- | --- | --- | --- |
| **SWE-bench / SWE-bench Pro** | 真实 GitHub Issue 端到端修复 | 多文件定位、补丁应用、测试隔离与 Harness 一致性 | https://github.com/SWE-bench/SWE-bench |
| **OpenHands** (原 OpenDevin) | 复合 Agent 架构与沙箱评测 Harness | `EventStream`、Runtime 沙箱、Microagents 与安全分析器 | https://github.com/All-Hands-AI/OpenHands |
| **Model Context Protocol (MCP)** | 工具/资源/长任务标准协议 | 无状态内核、Tasks 长任务扩展、Tool Poisoning 防御 | https://modelcontextprotocol.io/ |
| **MIT 6.5840 (原 6.824)** | 分布式系统（Raft / MVCC） | Go 实战实验室体系 | https://pdos.csail.mit.edu/6.824/ |
| **Jepsen (`jepsen.io`)** | 分布式数据库一致性与混沌注入 | Knossos / Elle 一致性验证器与故障解剖 | https://jepsen.io/ |
| **一线工程师博客** | AI/LLM 生产工程 | Lilian Weng (`lilianweng.github.io`)、Chip Huyen (`huyenchip.com`)、Simon Willison (`simonwillison.net`)、Eugene Yan (`eugeneyan.com`)、Hamel Husain (`hamel.dev`) | 各自个人站点 |

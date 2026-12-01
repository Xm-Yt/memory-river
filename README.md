<div align="center">

[![中文](https://img.shields.io/badge/%E4%B8%AD%E6%96%87-ff7aa8?style=for-the-badge)](#中文)
[![English](https://img.shields.io/badge/English-c084fc?style=for-the-badge)](#english)
[![Quickstart](https://img.shields.io/badge/Quickstart-f472b6?style=for-the-badge)](#quickstart)

<br/>

<img src="assets/hero-banner.svg" alt="Memory River Hero Banner" width="100%" />

<br/>

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-ff8fb8?style=flat-square&logo=node.js&logoColor=white)
![ESM](https://img.shields.io/badge/Module-Pure%20ESM-c084fc?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-fb7185?style=flat-square)
![Zero-Dep Core](https://img.shields.io/badge/Core-Zero--Dependency-f472b6?style=flat-square)

**Everything Flows, Nothing Hallucinates · 让长期记忆像樱花河一样温柔流动与沉淀**

*一个轻量、带生命周期管理的经历记忆与上下文拼装引擎*

[![Run Demo](https://img.shields.io/badge/%E8%BF%90%E8%A1%8C_Quickstart-ff7aa8?style=for-the-badge)](#quickstart)
[![Architecture](https://img.shields.io/badge/%E6%9E%B6%E6%9E%84%E6%95%B0%E6%8D%AE%E6%B5%81-ffe4f0?style=for-the-badge)](#architecture)
[![Env Config](https://img.shields.io/badge/%E7%8E%AF%E5%A2%83%E5%8F%98%E9%87%8F-f3e8ff?style=for-the-badge)](#config)

</div>

---

<a id="中文"></a>

<img src="assets/sec-intro.svg" alt="INTRO | 简介" width="100%" />

**Memory River（记忆长河）** 是一个面向对话式 AI 的轻量级、带生命周期管理的经历记忆与上下文拼装引擎。基于纯 Node.js ESM 与只追加（append-only）JSONL 账本构建，无需外部向量数据库即可运行。

它将核心人设视作奔流不息的**主河道（Main River）**，将一次次具体的对话经历、约定与偏好抽象为汇入其中的**支流（Tributaries）**——每条支流都有自己的情绪峰值、重要度、时间衰减半衰期与生命周期状态，让 AI 既“记得住重点”，也懂得在双方翻篇后“体面地放手”。

<br/>

<img src="assets/sec-features.svg" alt="FEATURES | 核心能力" width="100%" />

| 能力模块 | 核心机制与设计亮点 |
|---|---|
| **生命周期状态机** | 支流支持 `active` / `damped` / `archived` 三态流转。当用户与助手就某件事达成明确的翻篇或解决共识后，支流标记为 `damped`（截流），不再主动唤醒。 |
| **时间衰减与免疫策略** | 综合字面/语义相关度、重要度、情绪峰值与指数半衰期计算召回优先级；核心偏好与里程碑可设为 `immune`（免疫衰减），并受单会话/全局配额上限约束。 |
| **三档渐进式开关** | 支持 `off` / `shadow` / `active` 三档模式。`shadow` 模式仅执行 dry-run 检索与判定并写入审计日志，验证稳定后再切入 `active`。 |
| **前缀缓存友好的拼装** | `composeRiver()` 采用滞回窗口锚点（`RECENT_CHAR_LOW_WATER` / `RECENT_CHAR_HIGH_WATER`）分批滑动近期对话，最大化保护 LLM Prefix Caching 命中率。 |
| **防编造本地逐字核验** | 轮后 LLM 判定（`river-judge-llm.mjs`）与每日支流沉淀（`river-ingest.mjs`）均强制要求输出原话片段，并在本地与真实对话原文逐字比对，未命中即丢弃。 |
| **可选语义与精排管线** | 支持本地 ONNX 向量（`@huggingface/transformers`）、兼容 `/v1/rerank` 的云端精排及冷归档回查，全程受严格检索耗时预算（`RIVER_RETRIEVAL_BUDGET_MS`）熔断保护。 |

<br/>

<a id="architecture"></a>
<img src="assets/sec-arch.svg" alt="ARCHITECTURE | 架构与数据流" width="100%" />

```mermaid
flowchart TD
    U["用户消息 + 会话 ID"] --> R["热河道召回 (river-recall.mjs)"]
    S[("river-state.jsonl (river-store.mjs)")] --> R
    R -->|"可选：本地向量 + 云端 Rerank + 冷归档"| C["上下文拼装 (river-bridge.mjs)"]
    P["MAIN-RIVER.md (主河道核心人设)"] --> C
    C -->|"Token 预算裁剪 + 前缀缓存锚点"| LLM["主对话模型"]
    LLM -->|"助手回复"| J["轮后判定 (river-judge.mjs / river-judge-llm.mjs)"]
    J -->|"逐字核验原话后更新状态"| S
    L[("每日对话流水")] -->|"异步批处理提炼"| I["支流沉淀 (river-ingest.mjs)"]
    I -->|"原话核验 + 摘要去重"| S
```

<details>
<summary><b>展开查看完整仓库目录结构</b></summary>

```text
memory-river/
├── assets/                        # README 视觉资源（Hero Banner 与分节头图）
├── src/
│   ├── river-bridge.mjs           # 核心桥接与上下文拼装（composeRiver / runRiverPostTurn）
│   ├── river-store.mjs            # JSONL 状态账本、文件锁与原子写入
│   ├── river-recall.mjs           # 热河道召回、时间衰减与渲染
│   ├── river-judge.mjs            # 轮后状态判定与本地逐字核验
│   ├── river-judge-llm.mjs        # OpenAI 兼容 LLM 判定适配器
│   ├── river-ingest.mjs           # 每日对话支流自动提炼管线
│   ├── river-semantic.mjs         # 本地向量语义检索与 sidecar 缓存
│   ├── river-rerank.mjs           # 云端 Rerank 精排模块
│   ├── river-cold-archive.mjs     # 冷归档回查模块
│   ├── river-policy.mjs           # 衰减与免疫策略限制
│   ├── river-context-budget.mjs   # 上下文分块 Token 预算控制
│   ├── river-retrieval-budget.mjs # 检索耗时预算控制
│   ├── river-recall-stats.mjs     # 召回命中统计
│   ├── river-write-sync.mjs       # Markdown 记忆与热河道同步
│   └── lib/                       # 基础工具库（原子写、时间锚、向量、Token 估算等）
├── examples/
│   ├── MAIN-RIVER.example.md      # 示例核心人设底稿
│   ├── river-mode.example.json    # 示例模式配置
│   ├── river-state.example.jsonl  # 示例虚构支流数据
│   └── quickstart.mjs             # 可直接运行的召回与拼装演示脚本
├── .env.example                   # 环境变量声明模板
├── .gitignore
├── LICENSE                        # MIT License
└── package.json
```

</details>

<br/>

<a id="quickstart"></a>
<a id="config"></a>
<img src="assets/sec-quickstart.svg" alt="QUICKSTART | 快速开始" width="100%" />

### 运行示例（零外部依赖）

环境要求：**Node.js >= 20.0.0**。核心字面/标签召回与上下文拼装无需安装任何 npm 依赖即可直接运行：

```bash
git clone https://github.com/your-org/memory-river.git
cd memory-river
cp .env.example .env
node examples/quickstart.mjs
```

### 环境变量说明

完整模板请见 [`.env.example`](.env.example)：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `RIVER_DATA_DIR` | `./data` | 运行时数据根目录 |
| `RIVER_ROOT` | `./data/river` | 存放 `river-state.jsonl` 与审计日志的目录 |
| `RIVER_MODE` | `off` | 总开关：`off` \| `shadow` \| `active` |
| `RIVER_SEMANTIC` | `off` | 本地向量语义召回开关 |
| `RIVER_RERANK` | `off` | 云端 Rerank 精排开关 |
| `RIVER_COLD_ARCHIVE` | `off` | 冷归档回查开关 |
| `RIVER_LLM_BASE_URL` | `https://api.deepseek.com/chat/completions` | 轮后判定与支流提炼使用的 OpenAI 兼容接口 |
| `RIVER_LLM_MODEL` | `deepseek-chat` | 判定与提炼模型名 |
| `RIVER_LLM_API_KEY` | *(空)* | 判定与提炼模型 API Key |
| `RIVER_RERANK_BASE_URL` | `https://api.siliconflow.cn/v1/rerank` | Rerank API 地址 |
| `RIVER_RERANK_MODEL` | `BAAI/bge-reranker-v2-m3` | Rerank 模型名 |
| `RIVER_RERANK_API_KEY` | *(空)* | Rerank API Key |
| `RIVER_EMBED_MODEL` | `Xenova/bge-small-zh-v1.5` | 本地 ONNX 嵌入模型（需安装 `@huggingface/transformers`） |
| `RIVER_RETRIEVAL_BUDGET_MS` | `1200` | 检索阶段硬超时预算（毫秒） |
| `RIVER_ASSISTANT_NAME` | `Assistant` | 拼装历史时的助手称呼 |
| `RIVER_USER_NAME` | `User` | 拼装历史时的用户称呼 |

---

<a id="english"></a>

## English Overview

**Memory River** is a lightweight, lifecycle-aware episodic memory and context-composition engine for conversational AI, built with pure Node.js ESM and append-only JSONL ledgers.

- **Lifecycle-Aware Tributaries (`active` / `damped` / `archived`)**: Once both user and assistant agree an event is resolved, it is marked `damped` and filtered from active recall.
- **Time Decay & Immune Policy**: Combines relevance, importance, emotional peak, and exponential half-life decay with per-conversation/global `immune` caps.
- **Prefix-Caching Friendly**: Uses hysteresis-based recent-window anchoring to keep prompt prefixes byte-stable across turns.
- **Verbatim Quote Verification**: Post-turn LLM judges and daily ingest extractors must supply exact quotes verified locally against real transcripts.

Run the zero-dependency demo:

```bash
node examples/quickstart.mjs
```

---

<div align="center">

Released under the [MIT License](LICENSE).

</div>

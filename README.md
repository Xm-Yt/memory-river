<div align="center">

# Memory River (记忆长河) v0.2.1

**轻量级、带生命周期管理的对话式 AI 经历记忆与上下文拼装引擎**

[![CI](https://github.com/xingmengyingtong7/memory-river/actions/workflows/ci.yml/badge.svg)](https://github.com/xingmengyingtong7/memory-river/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://img.shields.io/badge/version-v0.2.1-orange.svg)](https://github.com/xingmengyingtong7/memory-river/releases)

[中文](#中文) | [English](#english)

</div>

---

<a id="中文"></a>
## 中文

**Memory River（记忆长河）** 是一个面向对话式 AI 的轻量级、带生命周期管理的经历记忆与上下文拼装引擎。基于纯 Node.js ESM 与只追加（append-only）JSONL 账本构建，将长期记忆抽象为围绕核心人设（主河道 `MAIN-RIVER.md`）流动的“支流（Tributaries）”，支持时间衰减、双向共识截流（damped）、免疫保护（immune）、可选的本地语义向量检索、云端 Rerank 精排以及轮后 LLM 判定核验。

### 架构与数据流

```mermaid
flowchart TD
    U["用户消息 + 会话 ID"] --> R["召回管线 (river-recall.mjs)"]
    S[("river-state.jsonl (river-store.mjs)")] --> R
    R -->|"可选：本地向量 + Rerank + 冷归档"| C["上下文拼装器 (river-bridge.mjs)"]
    P["MAIN-RIVER.md (核心人设)"] --> C
    C -->|"带 Token 预算的 Prompt"| LLM["主对话模型"]
    LLM -->|"助手回复"| J["轮后判定 (river-judge.mjs / river-judge-llm.mjs)"]
    J -->|"本地逐字原话核验"| S
    L[("每日对话记录")] -->|"异步批处理"| I["支流提炼 (river-ingest.mjs)"]
    I -->|"原话核验 + 去重"| S
```

### 核心特性

- **支流生命周期管理（`active` / `damped` / `archived`）**：记忆不会无脑删除，也不会无限复读。当用户与助手就某件事达成明确的翻篇/解决共识后，支流会被标记为 `damped`（截流），不再主动进入上下文。
- **时间衰减与免疫策略（`slow` / `immune`）**：综合相关度、重要度、情绪峰值与指数半衰期计算召回分；支持为高价值偏好与里程碑设置 `immune`（免疫衰减）策略，并受单会话与全局配额上限约束。
- **三档渐进式开关（`off` / `shadow` / `active`）**：支持在 `shadow` 影子模式下只做 dry-run 审计而不改动账本，验证稳定后再切入 `active`。
- **前缀缓存友好的上下文拼装（Prefix Caching）**：通过滞回窗口锚点（`RECENT_CHAR_LOW_WATER` / `RECENT_CHAR_HIGH_WATER`）分批滑动近期对话，保持提示词前缀字节级稳定。
- **防编造本地逐字核验**：轮后状态判定（`river-judge-llm.mjs`）与每日支流沉淀（`river-ingest.mjs`）均强制要求输出原话片段，并在本地与真实对话原文逐字比对，未命中则直接丢弃。
- **可选语义检索与精排管线**：支持本地 ONNX 向量（`@huggingface/transformers`）、兼容 `/v1/rerank` 的云端精排及冷归档回查，并受严格检索超时预算（`RIVER_RETRIEVAL_BUDGET_MS`）保护。

### 快速开始

环境要求：**Node.js >= 20.0.0**（核心字面/标签召回与上下文拼装**零外部依赖**即可运行）。

```bash
git clone https://github.com/xingmengyingtong7/memory-river.git
cd memory-river
cp .env.example .env
node examples/quickstart.mjs
```

<details>
<summary>点击查看 <code>quickstart.mjs</code> 运行输出示例</summary>

```text
=== 1. Recall Tributaries ===
Query: 周末打算去森林步道徒步，顺便喝杯手冲耶加雪菲，之前那个上线加班的事就别提啦
Active matched tributaries: 2
  - [trib-20261110-coffee01] score=0.732 policy=immune tags=["咖啡","手冲","耶加雪菲","偏好"]
    summary: 用户周末早上习惯喝手冲浅烘耶加雪菲，不喜欢加糖或奶精。
  - [trib-20261115-hiking02] score=0.493 policy=slow tags=["爬山","徒步","周末计划","相机"]
    summary: 约好下个晴朗的周六去城郊森林步道徒步，顺便带微单拍秋叶。

=== 2. Compose River Context ===
Mode: active
Sections: 主河道(175 chars), 眼前(41 chars), 近几轮(19 chars), 记忆支流(189 chars), 时间(24 chars), 这一句(64 chars)
Recalled items injected: 2
```

</details>

### 仓库结构

```text
memory-river/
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

### 环境变量

完整配置说明请参考 [`.env.example`](.env.example)：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `RIVER_DATA_DIR` | `./data` | 运行时数据根目录 |
| `RIVER_ROOT` | `./data/river` | 存放 `river-state.jsonl` 与审计日志的目录 |
| `RIVER_MODE` | `off` | 全局模式开关：`off` \| `shadow` \| `active` |
| `RIVER_SEMANTIC` | `off` | 本地向量语义召回开关 |
| `RIVER_RERANK` | `off` | 云端 Rerank 精排开关 |
| `RIVER_COLD_ARCHIVE` | `off` | 冷归档回查开关 |
| `RIVER_LLM_BASE_URL` | `https://api.deepseek.com/chat/completions` | 判定/提炼用 OpenAI 兼容接口地址 |
| `RIVER_LLM_MODEL` | `deepseek-chat` | 轮后判定与支流提炼模型 ID |
| `RIVER_LLM_API_KEY` | *(空)* | 判定/提炼 LLM API 密钥 |
| `RIVER_RERANK_BASE_URL` | `https://api.siliconflow.cn/v1/rerank` | Rerank API 地址 |
| `RIVER_RERANK_MODEL` | `BAAI/bge-reranker-v2-m3` | Rerank 模型 ID |
| `RIVER_RERANK_API_KEY` | *(空)* | Rerank API 密钥 |
| `RIVER_EMBED_MODEL` | `Xenova/bge-small-zh-v1.5` | 本地 ONNX 向量模型 |
| `RIVER_RETRIEVAL_BUDGET_MS` | `1200` | 检索阶段最大耗时预算（毫秒） |
| `RIVER_ASSISTANT_NAME` | `Assistant` | 拼装历史中的助手称呼 |
| `RIVER_USER_NAME` | `User` | 拼装历史中的用户称呼 |

---

<a id="english"></a>
## English

**Memory River** is a lightweight, lifecycle-aware episodic memory and context-composition engine for conversational AI. Built with pure Node.js ESM modules and append-only JSONL ledgers, it models memories as "tributaries" flowing alongside a core persona ("Main River") — complete with time-decay, bilateral-consensus damping, immune protection, optional local semantic vector recall, cloud reranking, and post-turn LLM verification.

### Key Features

- **Lifecycle-Aware Tributaries (`active` / `damped` / `archived`)**: Memories aren't blindly deleted or endlessly repeated. Once both user and assistant reach a bilateral consensus that an event is resolved or closed, the tributary is marked `damped` and filtered from active recall.
- **Time Decay & Immune Policy (`slow` / `immune`)**: Combines relevance, importance, emotional peak, and exponential half-life decay, with configurable per-conversation and global `immune` caps for core preferences and milestones.
- **Three-Tier Rollout Modes (`off` / `shadow` / `active`)**: Safely evaluate recall and post-turn state transitions in `shadow` (dry-run audit) mode before enabling `active` state mutations.
- **Prefix-Caching Friendly Prompt Composition**: Uses hysteresis-based recent-window anchoring (`RECENT_CHAR_LOW_WATER` / `RECENT_CHAR_HIGH_WATER`) and deterministic section ordering to maximize LLM prefix cache hit rates.
- **Anti-Hallucination Local Verification**: Post-turn LLM judgments (`recalled` / `damped`) and daily tributary extraction (`river-ingest.mjs`) require verbatim quotes verified against the actual turn transcript.
- **Optional Semantic & Rerank Pipeline**: Supports local ONNX embeddings (`@huggingface/transformers`), optional cloud `/v1/rerank`, and cold-archive fallback within a strict retrieval latency budget (`RIVER_RETRIEVAL_BUDGET_MS`).

### Quickstart

Requirements: **Node.js >= 20.0.0** (zero external dependencies required for the core lexical/tag recall & composition demo).

```bash
git clone https://github.com/xingmengyingtong7/memory-river.git
cd memory-river
cp .env.example .env
node examples/quickstart.mjs
```

---

### 开源协议 / License

[MIT License](LICENSE)

---

### Related Project / 相关项目

- [Live Voice Gateway](https://github.com/xingmengyingtong7/live-voice-gateway) — 低延迟全双工实时语音通话网关 / Low-latency full-duplex real-time voice call gateway with WebAudio AudioWorklet client and memory lifecycle hooks.

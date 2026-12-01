# Memory River (记忆长河) v0.2.1

[English](#english) | [中文](#中文)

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

### Architecture & Data Flow

```mermaid
flowchart TD
    U["User Message + Conversation ID"] --> R["Recall Pipeline (river-recall.mjs)"]
    S[("river-state.jsonl (river-store.mjs)")] --> R
    R -->|"Optional: Semantic + Rerank + Cold Archive"| C["Context Composer (river-bridge.mjs)"]
    P["MAIN-RIVER.md (Core Persona)"] --> C
    C -->|"Token-Budgeted Prompt"| LLM["Main Conversational LLM"]
    LLM -->|"Assistant Reply"| J["Post-Turn Judge (river-judge.mjs / river-judge-llm.mjs)"]
    J -->|"Verify Verbatim Quotes"| S
    L[("Daily Transcripts")] -->|"Async Batch"| I["Tributary Ingest (river-ingest.mjs)"]
    I -->|"Quote Verified + Deduped"| S
```

### Quickstart

Requirements: **Node.js >= 20.0.0** (zero external dependencies required for the core lexical/tag recall & composition demo).

```bash
git clone https://github.com/xingmengyingtong7/memory-river.git
cd memory-river
cp .env.example .env
node examples/quickstart.mjs
```

### Environment Variables

See [`.env.example`](.env.example) for the full list of configurable variables:

| Variable | Default | Description |
|---|---|---|
| `RIVER_DATA_DIR` | `./data` | Base directory for runtime data |
| `RIVER_ROOT` | `./data/river` | Directory storing `river-state.jsonl` and audit logs |
| `RIVER_MODE` | `off` | Global switch: `off` \| `shadow` \| `active` |
| `RIVER_SEMANTIC` | `off` | Local vector semantic recall switch |
| `RIVER_RERANK` | `off` | Cloud reranker switch |
| `RIVER_COLD_ARCHIVE` | `off` | Cold archive fallback switch |
| `RIVER_LLM_BASE_URL` | `https://api.deepseek.com/chat/completions` | OpenAI-compatible chat completions endpoint for judge/ingest |
| `RIVER_LLM_MODEL` | `deepseek-chat` | Model ID for post-turn judge and ingest |
| `RIVER_LLM_API_KEY` | *(empty)* | API key for the judge/ingest LLM |
| `RIVER_RERANK_BASE_URL` | `https://api.siliconflow.cn/v1/rerank` | Rerank API endpoint |
| `RIVER_RERANK_MODEL` | `BAAI/bge-reranker-v2-m3` | Rerank model ID |
| `RIVER_RERANK_API_KEY` | *(empty)* | API key for reranking |
| `RIVER_EMBED_MODEL` | `Xenova/bge-small-zh-v1.5` | Local ONNX embedding model |
| `RIVER_RETRIEVAL_BUDGET_MS` | `1200` | Max latency budget (ms) for retrieval |
| `RIVER_ASSISTANT_NAME` | `Assistant` | Assistant label in composed history |
| `RIVER_USER_NAME` | `User` | User label in composed history |

---

<a id="中文"></a>
## 中文

**Memory River（记忆长河）** 是一个面向对话式 AI 的轻量级、带生命周期管理的经历记忆与上下文拼装引擎。基于纯 Node.js ESM 与只追加（append-only）JSONL 账本构建，将长期记忆抽象为围绕核心人设（主河道 `MAIN-RIVER.md`）流动的“支流（Tributaries）”，支持时间衰减、双向共识截流（damped）、免疫保护（immune）、可选的本地语义向量检索、云端 Rerank 精排以及轮后 LLM 判定核验。

### 核心特性

- **支流生命周期管理（`active` / `damped` / `archived`）**：记忆不会无脑删除，也不会无限复读。当用户与助手就某件事达成明确的翻篇/解决共识后，支流会被标记为 `damped`（截流），不再主动进入上下文。
- **时间衰减与免疫策略（`slow` / `immune`）**：综合相关度、重要度、情绪峰值与指数半衰期计算召回分；支持为高价值偏好与里程碑设置 `immune`（免疫衰减）策略，并受单会话与全局配额上限约束。
- **三档渐进式开关（`off` / `shadow` / `active`）**：支持在 `shadow` 影子模式下只做 dry-run 审计而不改动账本，验证稳定后再切入 `active`。
- **前缀缓存友好的上下文拼装（Prefix Caching）**：通过滞回窗口锚点（`RECENT_CHAR_LOW_WATER` / `RECENT_CHAR_HIGH_WATER`）分批滑动近期对话，保持提示词前缀字节级稳定。
- **防编造本地逐字核验**：轮后状态判定（`river-judge-llm.mjs`）与每日支流沉淀（`river-ingest.mjs`）均强制要求输出原话片段，并在本地与真实对话原文逐字比对，未命中则直接丢弃。
- **可选语义检索与精排管线**：支持本地 ONNX 向量（`@huggingface/transformers`）、兼容 `/v1/rerank` 的云端精排及冷归档回查，并受严格检索超时预算（`RIVER_RETRIEVAL_BUDGET_MS`）保护。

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

### 快速开始

环境要求：**Node.js >= 20.0.0**（核心字面/标签召回与上下文拼装零外部依赖即可运行）。

```bash
git clone https://github.com/xingmengyingtong7/memory-river.git
cd memory-river
cp .env.example .env
node examples/quickstart.mjs
```

### 开源协议

[MIT License](LICENSE)

---

### Related Project / 相关项目

- [Live Voice Gateway](https://github.com/xingmengyingtong7/live-voice-gateway) — Low-latency full-duplex real-time voice call gateway with WebAudio AudioWorklet client and memory lifecycle hooks / 低延迟全双工实时语音通话网关。

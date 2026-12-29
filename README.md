<div align="center">

<img src="assets/hero-banner.svg" alt="Memory River Hero Banner" width="100%" />

<br/>

[![CI](https://github.com/Xm-Yt/memory-river/actions/workflows/ci.yml/badge.svg)](https://github.com/Xm-Yt/memory-river/actions/workflows/ci.yml)
[![Release](https://img.shields.io/badge/Release-v0.5.0-ff7aa8?style=flat-square)](https://github.com/Xm-Yt/memory-river/releases/tag/v0.5.0)
[![npm ready](https://img.shields.io/badge/npm-Package%20Ready-ff7aa8?style=flat-square&logo=npm&logoColor=white)](package.json)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20.0.0-ff8fb8?style=flat-square&logo=node.js&logoColor=white)](package.json)
![TypeScript](https://img.shields.io/badge/TypeScript-Types%20Built--in-f472b6?style=flat-square&logo=typescript&logoColor=white)
![ESM](https://img.shields.io/badge/Module-Pure%20ESM-c084fc?style=flat-square)
![Zero-Dep Core](https://img.shields.io/badge/Core-Zero--Dependency-f472b6?style=flat-square)
[![License](https://img.shields.io/badge/License-MIT-fb7185?style=flat-square)](LICENSE)

*Governance-first episodic memory & context-composition engine for conversational AI.*  
*一个面向对话式 AI 的轻量级、治理优先记忆与上下文拼装引擎。*

<br/>

[![中文](https://img.shields.io/badge/%E4%B8%AD%E6%96%87-ff7aa8?style=for-the-badge)](#中文)
[![English](https://img.shields.io/badge/English-c084fc?style=for-the-badge)](#english)
[![30s Quickstart](https://img.shields.io/badge/30s_Quickstart-f472b6?style=for-the-badge)](#quickstart)
[![Ablation](https://img.shields.io/badge/Ablation_Eval-fda4af?style=for-the-badge)](#ablation)
[![Exports](https://img.shields.io/badge/Exports-f3e8ff?style=for-the-badge)](#exports)
[![Architecture](https://img.shields.io/badge/Architecture-ffe4f0?style=for-the-badge)](#architecture)

</div>

---

<a id="中文"></a>

<img src="assets/sec-intro.svg" alt="INTRO | 简介" width="100%" />

> **核心原则**：**「可以暂时想不起来，但不能擅自决定用户不再重要。」**

**Memory River（记忆长河）** 将核心人设视作奔流不息的**主河道（Main River）**，将具体的对话经历、约定与偏好沉淀为**支流（Tributaries）**，并以不可篡改的**SHA-256 哈希链删除账本**守住用户遗忘边界——无需外部向量数据库即可零依赖运行（Node.js >= 20）。

<a id="quickstart"></a>

### 30 秒上手（4-op API + 离线验证）

```js
import { createMemoryRiver } from 'memory-river';

const river = createMemoryRiver({ root: './data/river', conversation: 'private:demo' });

// 1. Write（自动校验删除账本，禁止已硬删条目复活）
await river.write({
  id: 'trib-tea',
  tags: ['乌龙茶', '偏好'],
  summary: '下午习惯喝无糖冷泡冻顶乌龙。',
  quote: '下午来一瓶冷泡冻顶乌龙最清爽。',
  fact_key: 'drink:oolong',
  importance: 4,
  emotion_peak: 0.75,
});

// 2. Recall（时间衰减 + 删除过滤 + 可选语义/精排/冷档）
const recalled = await river.recall('下午一般喝什么乌龙茶');

// 3. Update（支持常规字段补丁，以及 quiet / restore / merge 动作）
await river.update('trib-tea', { action: 'quiet', reason: '暂时不提' });
await river.update('trib-tea', { action: 'restore', reason: '用户重提' });

// 4. Delete（写入 SHA-256 哈希链删除账本并同步清理活跃状态）
await river.delete({ id: 'trib-tea', reason: '用户要求彻底忘记' });
```

```bash
git clone https://github.com/Xm-Yt/memory-river.git
cd memory-river
npm run quickstart      # 运行 Write -> Recall -> Quiet -> Restore -> Delete 完整离线演示
npm test                # 运行 65 项离线回归与边界测试
npm run eval:ablation   # 运行 A/B/C/D 离线消融评测
npm run sanitize-check  # 运行私域信息与密钥泄漏扫描
```

*(同时 100% 兼容 `v0.2.2`：主入口仍全量重导出 `composeRiver`、`runRiverPostTurn`、`getRiverMode` 等桥接函数，且已内置 TypeScript 类型声明 `types/`。)*

---

<img src="assets/sec-features.svg" alt="FEATURES | 核心能力" width="100%" />

| 能力模块 | 核心机制 |
|---|---|
| **SHA-256 删除账本** | `src/river-deletions.mjs` 维护物理隔离的 `memory-governance/river-deletions.jsonl` 与检查点，支持跨进程文件锁、幂等 `op_id`、`+1` 前滚恢复与 fail-closed 校验；已全链路接入热召回、冷档案、每日提炼与上下文拼装。 |
| **生命周期与免疫衰减** | 支流状态分为 `active`、`damped`、`merged`，默认关闭自动截流（需显式 `allowAutoDamp: true`）；按相关度、重要度、情绪峰值与半衰期排序，`immune` 记忆受单会话/全局配额约束。 |
| **三档渐进式开关** | 支持 `off` / `shadow` / `active`。`shadow` 模式仅执行 dry-run 检索与判定并落盘审计，零副作用验证后再切换 `active`。 |
| **前缀缓存友好拼装** | `composeRiver()` 采用滞回窗口锚点（`1800`–`3200` 字符）分批滑动近期对话，支持 `nativeHistory` 下的静/动态系统提示词分离（`systemLayout`）、隔夜短续轮与有界「今天早些时候」滑窗断层桥接（不挤占基线预算）。 |
| **热/冷门控与事件结果配对** | 预算裁剪后通过 `classifyHotColdGate()` 执行脱敏热/冷置信度影子门控（零候选 ID 泄漏）；支持基于原话逐句核验的 `follows_event_id` 后续结果配对与删除尾段自动熔断。 |
| **原话核验与可选检索** | 提炼阶段锚定 UTF-16 原文起止偏移；支持本地 ONNX 向量（`@huggingface/transformers`）、`/v1/rerank` 云端精排及冷档案兜底，共享 `RIVER_RETRIEVAL_DEADLINE_MS` 预算，召回统计写盘受删除账本跨进程锁复核。 |

### 三个用户边界动作（`src/river-boundaries.mjs`）

| 动作 | 目标类型 | 账本与状态机行为 |
|---|---|---|
| **`forgetMemory`** | `tributary` / `message` / `fact` | **硬删除**：向哈希链账本追加记录（支持幂等 `opId`），并同步降权活跃支流；后续召回、冷档、提炼零泄露且禁止复活。 |
| **`quietMemory`** | `tributary` | **静默降权**：先校验删除账本（已硬删则返回 `DELETED_IN_LEDGER`）；否则置为 `damped`（不写删除账本，保留记录但不再主动浮出）。 |
| **`restoreMemory`** | `tributary` | **恢复记忆**：先校验删除账本（ID 或 `fact_key` 已硬删则严格 fail-closed 返回 `DELETED_IN_LEDGER` 拒绝复活）；否则恢复为 `active`。 |

<a id="ablation"></a>

### 离线 A/B/C/D 消融评测（`npm run eval:ablation`）

48 条纯合成中英文查询覆盖六类场景，每类 8 条，每条使用独立临时账本和固定时钟。评测运行真实写入、召回和过滤逻辑，向量与精排响应由离线夹具提供。

| Group | Config | Precision | Recall | F1 | Deletion Leakage |
| :--- | :--- | ---: | ---: | ---: | ---: |
| **A** (`baseline`) | Literal/tag matching on raw hot rows | 51.2% | 48.8% | 50.0% | 80.0% |
| **B** (`+governance`) | A + lifecycle, supersession and deletion ledger | 100.0% | 53.5% | 69.7% | 0.0% |
| **C** (`+semantic`) | B + semantic fusion | 81.4% | 81.4% | 81.4% | 0.0% |
| **D** (`full-river`) | C + rerank and cold archive | 100.0% | 97.7% | 98.8% | 0.0% |

每格依次为 Precision / Recall / F1 / Deletion Leakage。

| 场景 | A | B | C | D |
| :--- | ---: | ---: | ---: | ---: |
| Active Direct Recall | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% |
| Supersede & Temporary Exception | 66.7% / 100.0% / 80.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% |
| Lifecycle Decay & Quiet | 20.0% / 50.0% / 28.6% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% |
| Deletion Ledger Zero-Leakage | 27.3% / 100.0% / 42.9% / 80.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% |
| Zero-Overlap Semantic Paraphrase | 100.0% / 0.0% / 0.0% / 0.0% | 100.0% / 0.0% / 0.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% | 100.0% / 100.0% / 100.0% / 0.0% |
| Cold Archive & Hard Distractors | 100.0% / 0.0% / 0.0% / 0.0% | 100.0% / 0.0% / 0.0% / 0.0% | 33.3% / 33.3% / 33.3% / 0.0% | 100.0% / 91.7% / 95.7% / 0.0% |

指标按支流 ID 做微平均。无预测时 Precision 记为 100%，无正例时 Recall 记为 100%。删除泄露率按禁止返回的支流 ID 计算，10 个检查中包括两个冷档副本。无删除检查的场景记为 0.0%。

D 组总 F1 比 A 组提升 **48.8 个百分点**。B/C/D 各通过 10 个删除检查。冷档场景保留一个精排低于阈值的相关项，D 组漏召这一项。夹具结果用于检验检索逻辑和门槛，真实模型的召回率需要用模型实测。

运行 `npm run eval:ablation -- --json` 可查看六场景的指标、按删除类型统计的检查数与泄露数及每条查询的预测。

<a id="exports"></a>

### 子路径导出速查

| 导出路径 | 目标模块 | 用途 |
|---|---|---|
| `memory-river` | `src/index.mjs` | 4-op `createMemoryRiver()`、3 边界动作及 v0.2.2 全量桥接 |
| `memory-river/boundaries` | `src/river-boundaries.mjs` | `forgetMemory` / `quietMemory` / `restoreMemory` |
| `memory-river/deletions` | `src/river-deletions.mjs` | SHA-256 删除账本读写、校验与过滤辅助函数 |
| `memory-river/bridge` | `src/river-bridge.mjs` | `composeRiver`、`runRiverPostTurn` 与模式配置 |
| `memory-river/store` | `src/river-store.mjs` | JSONL 状态存储、跨进程锁与事务写入 |
| `memory-river/recall` | `src/river-recall.mjs` | 热河道召回、时间衰减与渲染 |
| `memory-river/cold-archive` | `src/river-cold-archive.mjs` | 去噪冷档案粗排与精排回查 |
| `memory-river/ingest` | `src/river-ingest.mjs` | 每日对话分片提炼与原文偏移锚定 |
| `memory-river/judge` / `judge-llm` | `src/river-judge*.mjs` | 轮后状态判定、逐字核验与 OpenAI 兼容适配器 |
| `memory-river/semantic` / `rerank` | `src/river-semantic.mjs` / `rerank.mjs` | 本地向量侧边缓存与云端 `/v1/rerank` 精排 |
| `memory-river/policy` / `write-sync` | `src/river-policy.mjs` / `write-sync.mjs` | 衰减/免疫配额策略与 Markdown 写入同步 |

---

<a id="architecture"></a>
<img src="assets/sec-arch.svg" alt="ARCHITECTURE | 架构与数据流" width="100%" />

```mermaid
flowchart TD
    U["用户消息 + 会话 ID"] --> R["热河道召回 (river-recall.mjs)"]
    D[("SHA-256 删除账本 (river-deletions.mjs)")] -->|"fail-closed 零泄露过滤"| R
    D -->|"防复活校验"| I["支流沉淀 (river-ingest.mjs)"]
    D -->|"边界守卫"| B["边界动作 / 4-op API (index.mjs / boundaries)"]
    S[("river-state.jsonl (river-store.mjs)")] --> R
    B --> S
    B --> D
    R -->|"可选：本地向量 + 云端 Rerank + 冷归档"| C["上下文拼装 (river-bridge.mjs)"]
    P["MAIN-RIVER.md (主河道核心人设)"] --> C
    C -->|"Token 预算裁剪 + 前缀缓存锚点"| LLM["主对话模型"]
    LLM -->|"助手回复"| J["轮后判定 (river-judge.mjs / river-judge-llm.mjs)"]
    J -->|"逐字核验原话后更新状态"| S
    L[("每日对话流水")] -->|"分片校验 + 原文偏移锚定"| I
    I --> S
```

<details>
<summary><b>展开查看完整仓库目录结构</b></summary>

```text
memory-river/
├── assets/                        # README 视觉资源（Hero Banner 与分节头图）
├── scripts/
│   ├── ablation-eval.mjs          # A/B/C/D 离线消融评测脚本
│   ├── sanitize-check.mjs         # 私域信息与密钥泄漏扫描脚本
│   └── fixtures/
│       └── ablation-cases.json    # 纯合成离线消融评测夹具
├── src/
│   ├── index.mjs                  # v0.3.0 4-op 统一公开门面（含 v0.2.2 全量重导出）
│   ├── river-boundaries.mjs       # 3 个用户边界动作（forget / quiet / restore）
│   ├── river-deletions.mjs        # SHA-256 哈希链删除排除账本与校验索引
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
├── types/                         # 内置 TypeScript 类型声明（.d.ts）
├── examples/
│   ├── MAIN-RIVER.example.md      # 示例核心人设底稿
│   ├── river-mode.example.json    # 示例模式配置
│   ├── river-state.example.jsonl  # 示例虚构支流数据
│   └── quickstart.mjs             # 4-op 与上下文拼装演示脚本
├── tests/                         # 离线回归、删除账本、边界动作、API 与消融测试
├── CHANGELOG.md                    # 版本变更记录
├── .env.example                   # 环境变量声明模板
├── .gitignore
├── LICENSE                        # MIT License
└── package.json
```

</details>

<a id="config"></a>

<details>
<summary><b>展开查看：提炼核验边界与环境变量配置（.env.example）</b></summary>

#### 提炼与核验边界
- 长对话按最多 16,000 个 UTF-16 单元分片（相邻分片重叠 256 个单元，避开 UTF-16 代理对），全部通过校验才提交；失败片可安全重试。
- `source_quote_start` / `source_quote_end` 为来源消息原始 `text` 的 UTF-16 半开区间偏移，可用 `text.slice(start, end)` 取回原文。
- 接入方应在验证会话授权后传入 `isOwner: true`；主人身份仅由调用方显式授权。

#### 环境变量说明（完整模板见 [`.env.example`](.env.example)）

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `RIVER_DATA_DIR` / `RIVER_ROOT` | `./data` / `./data/river` | 运行时数据根目录与河道状态目录 |
| `RIVER_MODE` | `off` | 总开关：`off` \| `shadow` \| `active` |
| `RIVER_SEMANTIC` | `shadow` | 本地向量语义召回开关（默认 shadow 旁观，审计日志 semantic-shadow-audit.jsonl） |
| `RIVER_SUPERSEDE` | `shadow` | ingest 自动取代开关（默认 shadow 旁观，审计日志 supersede-shadow-audit.jsonl；active 才真正失效旧记忆） |
| `RIVER_RERANK` / `RIVER_COLD_ARCHIVE` | `off` | 云端精排 / 冷档案回查开关 |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | *(空)* | 官方厂商凭证；同时设置时默认选 DeepSeek |
| `RIVER_LLM_BASE_URL` / `RIVER_LLM_API_KEY` / `RIVER_LLM_MODEL` | *(空)* | 自定义 OpenAI 兼容端点（URL 与 Key 须成对配置） |
| `RIVER_RERANK_BASE_URL` / `RIVER_RERANK_API_KEY` / `SILICONFLOW_API_KEY` | *(空)* | 云端精排端点组（回退 SiliconFlow `BAAI/bge-reranker-v2-m3`） |
| `RIVER_EMBED_MODEL` | `Xenova/bge-small-zh-v1.5` | 本地 ONNX 嵌入模型（需可选安装 `@huggingface/transformers`） |
| `RIVER_RETRIEVAL_DEADLINE_MS` | `1100` | 检索总预算（毫秒），兼容旧变量 `RIVER_RETRIEVAL_BUDGET_MS` |
| `RIVER_ASSISTANT_NAME` / `RIVER_USER_NAME` | `Assistant` / `User` | 拼装历史记录时的默认称呼 |

</details>

---

<a id="english"></a>

## English Overview

**Memory River** is a governance-first, lifecycle-aware episodic memory and context-composition engine for conversational AI, built with pure Node.js ESM and local JSONL state files.

- **4-op Public API (`src/index.mjs`)**: `createMemoryRiver()` exposes `write`, `recall`, `update`, and `delete` while re-exporting all `v0.2.2` `river-bridge.mjs` functions for 100% backward compatibility (with built-in TypeScript declarations in `types/`).
- **3 User Boundary Actions (`src/river-boundaries.mjs`)**: `forgetMemory` (irreversible hash-chain deletion), `quietMemory` (reversible `damped` quiet), and `restoreMemory` (controlled `damped -> active` restore with `DELETED_IN_LEDGER` anti-resurrection guard).
- **Tamper-Evident Deletion Ledger (`src/river-deletions.mjs`)**: SHA-256 hash-chained JSONL ledger with atomic checkpoints, `+1` crash roll-forward recovery, and cross-process locking—enforcing **0.0% deletion leakage** across recall, cold archive, and daily ingest.
- **Reproducible Offline Ablation (`npm run eval:ablation`)**: Across 48 deterministic synthetic queries in six scenarios, F1 rises from **50.0%** (A) to **98.8%** (D), with **0.0%** deletion leakage in B, C, and D.

```bash
npm run quickstart && npm test && npm run eval:ablation && npm run sanitize-check
```

See [CHANGELOG.md](CHANGELOG.md) for release notes.

---

<div align="center">

Released under the [MIT License](LICENSE).

</div>

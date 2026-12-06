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

*一个轻量、带生命周期管理的经历记忆与上下文拼装引擎*

[![Run Demo](https://img.shields.io/badge/%E8%BF%90%E8%A1%8C_Quickstart-ff7aa8?style=for-the-badge)](#quickstart)
[![Architecture](https://img.shields.io/badge/%E6%9E%B6%E6%9E%84%E6%95%B0%E6%8D%AE%E6%B5%81-ffe4f0?style=for-the-badge)](#architecture)
[![Env Config](https://img.shields.io/badge/%E7%8E%AF%E5%A2%83%E5%8F%98%E9%87%8F-f3e8ff?style=for-the-badge)](#config)

</div>

---

<a id="中文"></a>

<img src="assets/sec-intro.svg" alt="INTRO | 简介" width="100%" />

**Memory River（记忆长河）** 是一个面向对话式 AI 的轻量级、带生命周期管理的经历记忆与上下文拼装引擎。使用 Node.js ESM 与本地 JSONL 状态文件，无需外部向量数据库即可运行。

它将核心人设视作奔流不息的**主河道（Main River）**，将一次次具体的对话经历、约定与偏好抽象为汇入其中的**支流（Tributaries）**。每条支流包含情绪峰值、重要度和生命周期状态，可随时间衰减，也可手动截流。

<br/>

<img src="assets/sec-features.svg" alt="FEATURES | 核心能力" width="100%" />

| 能力模块 | 核心机制与设计亮点 |
|---|---|
| **生命周期状态机** | 支流状态为 `active`、`damped` 或 `merged`。常规召回过滤已截流或已合流的条目。自动截流默认关闭，调用方可显式启用 `allowAutoDamp: true`。 |
| **时间衰减与免疫策略** | 综合字面/语义相关度、重要度、情绪峰值与指数半衰期计算召回优先级；核心偏好与里程碑可设为 `immune`（免疫衰减），并受单会话/全局配额上限约束。 |
| **三档渐进式开关** | 支持 `off` / `shadow` / `active` 三档模式。`shadow` 模式仅执行 dry-run 检索与判定并写入审计日志，验证稳定后再切入 `active`。 |
| **前缀缓存友好的拼装** | `composeRiver()` 采用滞回窗口锚点（`RECENT_CHAR_LOW_WATER` / `RECENT_CHAR_HIGH_WATER`）分批滑动近期对话，减少近期对话窗口移动带来的前缀变化。 |
| **原话与偏移核验** | 轮后判定核验本轮对话中的引用。每日提炼把引用锚定到当前分片内的一条来源消息，保存原文与起止偏移。 |
| **可选语义与精排管线** | 支持本地 ONNX 向量（`@huggingface/transformers`）、兼容 `/v1/rerank` 的云端精排及冷归档回查，可选检索阶段共享 `RIVER_RETRIEVAL_DEADLINE_MS` 时间预算。 |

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
    I -->|"分片校验 + 原文偏移锚定 + 去重"| S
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

<br/>

<a id="quickstart"></a>
<a id="config"></a>
<img src="assets/sec-quickstart.svg" alt="QUICKSTART | 快速开始" width="100%" />

### 运行示例（零外部依赖）

环境要求：**Node.js >= 20.0.0**。核心字面/标签召回与上下文拼装无需安装任何 npm 依赖即可直接运行：

```bash
git clone https://github.com/Xm-Yt/memory-river.git
cd memory-river
npm run quickstart
npm test
npm run eval:ablation
npm run sanitize-check
```

### 4-op 公开 API 快速上手（`createMemoryRiver`）

主入口 `memory-river`（`src/index.mjs`）提供 `createMemoryRiver()` 4-op 门面（`write` / `recall` / `update` / `delete`），同时 100% 重导出 `v0.2.2` 的 `composeRiver` 等桥接函数：

```js
import { createMemoryRiver } from 'memory-river';

const river = createMemoryRiver({ root: './data/river', conversation: 'private:demo' });

await river.write({
  id: 'trib-tea',
  tags: ['乌龙茶', '偏好'],
  summary: '下午习惯喝无糖冷泡冻顶乌龙。',
  quote: '下午来一瓶冷泡冻顶乌龙最清爽。',
  fact_key: 'drink:oolong',
  importance: 4,
  emotion_peak: 0.75,
});

const recalled = await river.recall('下午一般喝什么乌龙茶');
await river.update('trib-tea', { action: 'quiet', reason: '暂时不提' });
await river.update('trib-tea', { action: 'restore', reason: '用户重提' });
await river.delete({ id: 'trib-tea', reason: '用户要求彻底忘记' });
```

### 三个用户边界动作（`src/river-boundaries.mjs`）

遵循「可以暂时想不起来，但不能擅自决定用户不再重要」原则，提供与 HTTP 路由和宿主人物无关的 3 个标准动作：

| 动作 | 语义与账本行为 |
|---|---|
| **`forgetMemory`** | **硬删除**：向 `memory-governance/river-deletions.jsonl` 写入 SHA-256 哈希链记录（支持 `tributary` / `message` / `fact` 与幂等 `opId`），同步降权活跃支流；全链路（热召回、冷档案、每日提炼、上下文拼装）零泄露且禁止复活。 |
| **`quietMemory`** | **静默降权**：先校验删除账本（已硬删则返回 `DELETED_IN_LEDGER`）；否则调用 `dampTributary` 将支流置为 `damped`（不写删除账本，保留可审计记录但不再主动浮出）。 |
| **`restoreMemory`** | **恢复记忆**：先校验删除账本（目标 ID 或其 `fact_key` 已在账本中则严格 fail-closed 返回 `DELETED_IN_LEDGER` 拒绝复活）；否则调用 `reopenTributary` 恢复为 `active`。 |

### 离线 A/B/C/D 消融评测（`npm run eval:ablation`）

在 8 条涵盖活跃事实、静默/过期旧事、删除账本防线、零字面重叠语义改写与冷档长尾的纯合成用例上实测：

| Group | Config | Precision | Recall | F1 | Deletion Leakage |
| :--- | :--- | ---: | ---: | ---: | ---: |
| **A** (`baseline`) | Literal/tag matching only (no lifecycle, no deletions) | 33.3% | 50.0% | 40.0% | 66.7% |
| **B** (`+governance`) | Lifecycle + expiry + river-deletions ledger | 100.0% | 50.0% | 66.7% | 0.0% |
| **C** (`+semantic`) | B + deterministic local semantic fusion | 75.0% | 75.0% | 75.0% | 0.0% |
| **D** (`full-river`) | C + rerank + cold archive + deletion ledger | 100.0% | 100.0% | 100.0% | 0.0% |

> `D` 组相比纯字面/标签基线 `A` 组综合 **F1 提升 +60.0pp**，且治理后的 **B/C/D 三组删除泄露率均为 0.0%**。

### 提炼与核验的边界

- 长对话按最多 16,000 个 UTF-16 单元分片，相邻分片通常重叠 256 个单元。分片边界会避开 Emoji 等字符的 UTF-16 代理对。每片的响应全部通过协议检查后才提交本次提炼。某片失败时，下次会从头重跑这一批。
- 提炼匹配时会忽略空白和常见引号。`source_quote_start` 与 `source_quote_end` 是来源消息原始 `text` 的 UTF-16 偏移，结束位置不包含在内。用 `text.slice(start, end)` 可取回持久化的原文。读取旧记录时可能没有偏移字段。
- 一条原话须完整落在同一分片的一条来源消息内。跨消息合并、多处分散的证据以及未被模型提取的内容仍可能遗漏。核验确认引用出现在原文中，摘要仍可能误解原意，召回也可能遗漏相关记忆。
- 接入方应在验证会话授权后传入 `isOwner: true`。主人身份只由调用方授权。

### 环境变量说明

进程从环境变量读取配置。启用可选服务时，请在启动环境中载入所需配置。模板见 [`.env.example`](.env.example)。

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `RIVER_DATA_DIR` | `./data` | 运行时数据根目录 |
| `RIVER_ROOT` | `./data/river` | 存放 `river-state.jsonl` 与审计日志的目录 |
| `RIVER_MODE` | `off` | 总开关：`off` \| `shadow` \| `active` |
| `RIVER_SEMANTIC` | `off` | 本地向量语义召回开关 |
| `RIVER_RERANK` | `off` | 云端 Rerank 精排开关 |
| `RIVER_COLD_ARCHIVE` | `off` | 冷归档回查开关 |
| `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | *(空)* | 分别使用对应厂商的官方地址。两者都配置时默认选 DeepSeek |
| `RIVER_LLM_BASE_URL` / `RIVER_LLM_API_KEY` | *(空)* | 通用 Key 须与显式地址成对配置 |
| `RIVER_LLM_MODEL` | 按地址选择 | DeepSeek 默认 `deepseek-chat`，OpenAI 默认 `gpt-4o-mini`。其他端点可显式配置模型 |
| `RIVER_RERANK_BASE_URL` / `RIVER_RERANK_API_KEY` | *(空)* | 精排地址与凭证须同组填写，可选填 `RIVER_RERANK_MODEL`。优先使用完整的 `RIVER_RERANK_*` 组，其次用完整的旧 `RERANK_*` 组 |
| `SILICONFLOW_API_KEY` | *(空)* | 没有完整精排配置组时，使用 SiliconFlow 官方地址与默认模型 `BAAI/bge-reranker-v2-m3` |
| `RIVER_EMBED_MODEL` | `Xenova/bge-small-zh-v1.5` | 本地 ONNX 嵌入模型（需安装 `@huggingface/transformers`） |
| `RIVER_RETRIEVAL_DEADLINE_MS` | `1100` | 检索预算（毫秒）。新值为空或无效时检查旧变量 `RIVER_RETRIEVAL_BUDGET_MS` |
| `RIVER_ASSISTANT_NAME` | `Assistant` | 拼装历史时的助手称呼 |
| `RIVER_USER_NAME` | `User` | 拼装历史时的用户称呼 |

---

<a id="english"></a>

## English Overview

**Memory River** is a lightweight, lifecycle-aware episodic memory and context-composition engine for conversational AI, built with Node.js ESM and local JSONL state files.

- **4-op API & Boundary Governance (v0.3.0)**: `createMemoryRiver()` exposes `write`, `recall`, `update`, and `delete` alongside `forgetMemory`, `quietMemory`, and `restoreMemory`, backed by a tamper-evident SHA-256 hash-chain deletion ledger (`src/river-deletions.mjs`) with 0.0% deletion leakage across hot recall, cold archive, and ingest.
- Tributaries have `active`, `damped`, or `merged` states. Automatic damping requires an explicit opt-in.
- **Time Decay & Immune Policy**: Combines relevance, importance, emotional peak, and exponential half-life decay with per-conversation/global `immune` caps.
- Recent-window anchoring reduces how often the prompt prefix changes.
- Ingest verifies quotes within their source windows and records UTF-16 offsets into the original message. An extraction error aborts progress for the batch. Models can still miss facts or produce inaccurate summaries.

The demo and offline tests run without installing dependencies.

```bash
npm run quickstart
npm test
npm run eval:ablation
npm run sanitize-check
```

See the [changelog](CHANGELOG.md) for release notes.

---

<div align="center">

Released under the [MIT License](LICENSE).

</div>

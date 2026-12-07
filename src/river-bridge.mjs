/**
 * 记忆长河 V0.2 · 三档开关微创桥接模块 (river-bridge.mjs)
 *
 * 职责与护栏：
 *   1. getRiverMode()：优先读取 river-mode.json（容错解析，非法值回退），其次读 process.env.RIVER_MODE，
 *      默认返回 'off'，仅接受 'off' | 'shadow' | 'active'。
 *   2. ensureRiverInitialized(root)：幂等初始化——若 root/river-state.jsonl 不存在，自动从 river-seeds.json
 *      写入 18 条初始支流（保留 damped 状态与 state_reason），重复调用绝不重复写。
 *   3. composeRiver(...)：纯净拼装（MAIN-RIVER.md + 按需附件/系统事件/唱歌/工具约定 + 眼前这个人 + 表情包目录 +
 *      近几轮原文与时间锚 + recallTributaries 命中支流 + 当前时间与 NOW_MARK），返回结构 100% 兼容旧 compose()。
 *   4. runRiverPostTurn(...)：全程 try/catch 兜底绝不抛错影响主对话。
 *      - off：直接返回；
 *      - shadow：强制 dryRun: true，调用 recallTributaries + judgeRiverTurn({ dryRun: true, llmJudge })，
 *        仅追加一行审计 JSON 至 <riverRoot>/shadow-audit.jsonl；
 *      - active：若本轮 composed.river?.items?.length > 0，调用 judgeRiverTurn({ dryRun: false, turnKey, llmJudge })
 *        更新 river-state.jsonl，并追加一行决策流水至 <riverRoot>/turn-decisions.jsonl。
 */
import { incomingLedgerId } from './lib/message-identity.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { createRiverStore, enqueueWrite } from './river-store.mjs';
import {
  CAUSALITY_TOLERANCE_MS,
  isFutureTimestamp,
  isMetaOrLiteralQuery,
  isTributaryExpired,
  parseValidOccurredMs,
  recallTributaries,
  renderRiverRecallRows,
} from './river-recall.mjs';
import { judgeRiverTurn } from './river-judge.mjs';
import { createLlmRiverJudge } from './river-judge-llm.mjs';
import { warmupSemanticModel } from './river-semantic.mjs';
import {
  DEFAULT_COLD_MAX_ITEMS,
  DEFAULT_COLD_PRE_COS,
  DEFAULT_COLD_RERANK_THRESHOLD,
  DEFAULT_COLD_TOP_K,
  recallColdArchive,
  renderColdArchiveRecallRows,
  resolveColdArchiveConversation,
} from './river-cold-archive.mjs';
import { recordRecalls } from './river-recall-stats.mjs';
import { createRiverRetrievalBudget } from './river-retrieval-budget.mjs';
import { budgetRiverSections } from './river-context-budget.mjs';
import { anchorLine, readLastSpokeAt, timeAnchorEnabled } from './lib/time-anchor.mjs';
import { lastStretch as lastStretchOf, lastStretchNote } from './lib/last-stretch.mjs';
import { attachMessageSpans, contextProvenance, messageRef } from './lib/context-provenance.mjs';
import { filterStudyHistoryItems } from './lib/study-history-filter.mjs';
import { readSystemEvents } from './lib/system-events.mjs';
import { sectionBudget, OUTPUT_RESERVE_TOKENS } from './lib/budget-room.mjs';
import { readLab, renderLab } from './lib/voice-lab.mjs';
import { loadKnowledgePointers } from './lib/knowledge-card-index.mjs';
import { isMessageDeleted, isTributaryDeleted, loadDeletionIndex } from './river-deletions.mjs';

export const VALID_RIVER_MODES = new Set(['off', 'shadow', 'active']);
const DEFAULT_DATA_DIR = process.env.RIVER_DATA_DIR || join(process.cwd(), 'data');
const DEFAULT_ASSISTANT_NAME = process.env.RIVER_ASSISTANT_NAME || 'Assistant';
const DEFAULT_USER_NAME = process.env.RIVER_USER_NAME || 'User';
const DEFAULT_NOW_MARK = '\n\n<!-- 上面是我的底子，下面是这一句 -->\n\n';
export const RECENT_CHAR_BUDGET = 2500;
export const RECENT_CHAR_LOW_WATER = 1800;
export const RECENT_CHAR_HIGH_WATER = 3200;
const TOOLS_CONVENTION_CUE =
  /写日记|日记|派活|派发|布置任务|小弟|子会话|父对话|delegate|write_journal|dsh/i;
const MEMORY_SEEKING_CUE =
  /还记得|记不记得|记得吗|上次|上回|之前说|以前|什么时候|我喜欢|我讨厌|忘了吗|忘了没|提过|说过吗|答应过|约好|那次|那件事|哪天|几号|多久前/u;

export function isMemorySeekingQuery(text = '') {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 2 || trimmed.length > 240) return false;
  if (isMetaOrLiteralQuery(trimmed)) return false;
  return MEMORY_SEEKING_CUE.test(trimmed);
}

/**
 * 按会话记录「刚才聊到哪儿」窗口的起始锚点，实现分批滞回截断（Prefix Caching 优化）：
 *   - 连续多轮对话中，只要从锚点到末尾的总字数 <= RECENT_CHAR_HIGH_WATER (3200)，
 *     起始锚点保持不变，新消息仅在尾部纯追加，使整个历史区块前缀字节级稳定；
 *   - 当首次建锚或超过 RECENT_CHAR_HIGH_WATER (3200) 时，从末尾往前收缩到 <= RECENT_CHAR_LOW_WATER (1800)，
 *     更新起始锚点，从而把“每轮逐条踢最老 1 条（每轮全量缓存失效）”改为“每 ~10-15 轮分批滑动一次”。
 */
const recentWindowAnchors = new Map();

function recentAnchorKeyOf(ref, index, line) {
  if (ref?.messageId) return `id:${ref.messageId}`;
  if (ref?.file && ref?.line) return `loc:${ref.file}#${ref.line}`;
  return `line:${index}:${String(line ?? '').slice(0, 64)}`;
}

function truncateSingleOverlongLine(line, ref, budget = RECENT_CHAR_BUDGET) {
  const headChars = Math.floor(budget * 0.45);
  const tailChars = budget - headChars;
  const omitted = Math.max(0, line.length - headChars - tailChars);
  return {
    line: `${line.slice(0, headChars)}\n…（这一条中途省略 ${omitted} 字，只留开头和结尾；要看全文就 search_history）…\n${line.slice(-tailChars)}`,
    ref: { ...(ref ?? {}), truncatedOriginal: true },
  };
}

function computeLowWaterStartIndex(lines, lowWater = RECENT_CHAR_LOW_WATER, fallbackBudget = RECENT_CHAR_BUDGET) {
  let used = 0;
  let startIdx = lines.length - 1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const len = lines[i].length;
    const nextUsed = used === 0 ? len : used + 1 + len;
    if (nextUsed > lowWater) {
      if (used === 0) {
        // 最新单条本身超过 lowWater（但可能 <= fallbackBudget），至少保留最新这一条
        startIdx = i;
      }
      break;
    }
    used = nextUsed;
    startIdx = i;
  }
  return startIdx;
}

export function resetRecentWindowAnchors() {
  recentWindowAnchors.clear();
}

/**
 * 1a. 单次读取并解析 river-mode.json（供同轮复用，避免多路重复同步 IO；直接调用子函数仍实时读盘）。
 */
export function readRiverModeConfig({ dataDir = DEFAULT_DATA_DIR, modeFile } = {}) {
  const file = modeFile || join(dataDir, 'memoryd', 'river-mode.json');
  let parsed = null;
  try {
    if (existsSync(file)) {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw;
      }
    }
  } catch {
    /* 配置文件损坏或无法解析时安全回退 */
  }
  return { file, parsed };
}

/**
 * 1. 读取当前记忆长河运行档位：'off' | 'shadow' | 'active'（默认 'off'）。
 *    优先级：river-mode.json > process.env.RIVER_MODE > 'off'。
 */
export function getRiverMode({ dataDir = DEFAULT_DATA_DIR, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile }).parsed;
  const fileMode = String(parsed?.mode ?? '').trim().toLowerCase();
  if (VALID_RIVER_MODES.has(fileMode)) {
    return fileMode;
  }

  const envMode = String(env?.RIVER_MODE ?? '').trim().toLowerCase();
  if (VALID_RIVER_MODES.has(envMode)) {
    return envMode;
  }
  return 'off';
}

/**
 * 1b. 读取语义召回独立开关：'off' | 'shadow' | 'active'（默认 'shadow'）。
 *     优先级：river-mode.json.semantic > process.env.RIVER_SEMANTIC > 'shadow'。
 */
export function getRiverSemanticConfig({ dataDir = DEFAULT_DATA_DIR, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile }).parsed;
  let semantic = '';
  let timeoutMs;
  let tCos;
  let tCosMid;
  let marginMin;
  let tFinal;
  if (parsed) {
    const fileSemantic = String(parsed?.semantic ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(fileSemantic)) semantic = fileSemantic;
    if (Number.isFinite(Number(parsed?.semanticTimeoutMs)) && Number(parsed.semanticTimeoutMs) > 0) {
      timeoutMs = Number(parsed.semanticTimeoutMs);
    }
    if (Number.isFinite(Number(parsed?.semanticTCos))) {
      tCos = Number(parsed.semanticTCos);
    }
    if (Number.isFinite(Number(parsed?.semanticTCosMid))) {
      tCosMid = Number(parsed.semanticTCosMid);
    }
    if (Number.isFinite(Number(parsed?.semanticMarginMin))) {
      marginMin = Number(parsed.semanticMarginMin);
    }
    if (Number.isFinite(Number(parsed?.semanticTFinal))) {
      tFinal = Number(parsed.semanticTFinal);
    }
  }

  if (!semantic) {
    const envSemantic = String(env?.RIVER_SEMANTIC ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(envSemantic)) semantic = envSemantic;
  }

  return {
    semanticMode: semantic || 'shadow',
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(tCos !== undefined ? { tCos } : {}),
    ...(tCosMid !== undefined ? { tCosMid } : {}),
    ...(marginMin !== undefined ? { marginMin } : {}),
    ...(tFinal !== undefined ? { tFinal } : {}),
  };
}

/**
 * 1c. 读取云端轻量 Rerank 精排独立开关：'off' | 'shadow' | 'active'（默认 'off'）。
 *     优先级：river-mode.json.rerank > process.env.RIVER_RERANK > 'off'。
 */
export function getRiverRerankConfig({ dataDir = DEFAULT_DATA_DIR, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile }).parsed;
  let rerank = '';
  let threshold;
  let timeoutMs;
  let preCos;
  let topK;
  if (parsed) {
    const fileRerank = String(parsed?.rerank ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(fileRerank)) rerank = fileRerank;
    if (Number.isFinite(Number(parsed?.rerankThreshold))) {
      threshold = Number(parsed.rerankThreshold);
    }
    if (Number.isFinite(Number(parsed?.rerankTimeoutMs)) && Number(parsed.rerankTimeoutMs) > 0) {
      timeoutMs = Number(parsed.rerankTimeoutMs);
    }
    if (Number.isFinite(Number(parsed?.rerankPreCos))) {
      preCos = Number(parsed.rerankPreCos);
    }
    if (Number.isFinite(Number(parsed?.rerankTopK)) && Number(parsed.rerankTopK) > 0) {
      topK = Math.floor(Number(parsed.rerankTopK));
    }
  }

  if (!rerank) {
    const envRerank = String(env?.RIVER_RERANK ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(envRerank)) rerank = envRerank;
  }

  return {
    rerankMode: rerank || 'off',
    ...(threshold !== undefined ? { threshold } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(preCos !== undefined ? { preCos } : {}),
    ...(topK !== undefined ? { topK } : {}),
  };
}

/**
 * 1d. 读取去噪冷档案按需兜底独立开关：'off' | 'shadow' | 'active'（默认 'off'）。
 */
export function getRiverColdArchiveConfig({ dataDir = DEFAULT_DATA_DIR, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile }).parsed;
  let cold = '';
  let preCos;
  let topK;
  let rerankThreshold;
  let maxItems;
  let rerankTimeoutMs;
  if (parsed) {
    const fileCold = String(parsed?.coldArchive ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(fileCold)) cold = fileCold;
    if (Number.isFinite(Number(parsed?.coldPreCos))) preCos = Number(parsed.coldPreCos);
    if (Number.isFinite(Number(parsed?.coldTopK)) && Number(parsed.coldTopK) > 0) {
      topK = Math.floor(Number(parsed.coldTopK));
    }
    if (Number.isFinite(Number(parsed?.coldRerankThreshold))) {
      rerankThreshold = Number(parsed.coldRerankThreshold);
    }
    if (Number.isFinite(Number(parsed?.coldMaxItems)) && Number(parsed.coldMaxItems) > 0) {
      maxItems = Math.floor(Number(parsed.coldMaxItems));
    }
    if (Number.isFinite(Number(parsed?.rerankTimeoutMs)) && Number(parsed.rerankTimeoutMs) > 0) {
      rerankTimeoutMs = Number(parsed.rerankTimeoutMs);
    }
  }

  if (!cold) {
    const envCold = String(env?.RIVER_COLD_ARCHIVE ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(envCold)) cold = envCold;
  }

  return {
    coldMode: cold || 'off',
    preCos: preCos ?? DEFAULT_COLD_PRE_COS,
    topK: topK ?? DEFAULT_COLD_TOP_K,
    rerankThreshold: rerankThreshold ?? DEFAULT_COLD_RERANK_THRESHOLD,
    maxItems: maxItems ?? DEFAULT_COLD_MAX_ITEMS,
    ...(rerankTimeoutMs !== undefined ? { rerankTimeoutMs } : {}),
  };
}

/**
 * 1e. 读取 ingest 自动取代独立开关：'off' | 'shadow' | 'active'（默认 'shadow'）。
 *     优先级：river-mode.json.supersede > process.env.RIVER_SUPERSEDE > 'shadow'。
 *     默认 shadow 的原因：extractor 误填 supersedes/fact_key 会误杀无关记忆且
 *     无相关性护栏（安全复审第 1 项），真实模型误填率未测量前只旁观记录
 *     would-supersede 审计（supersede-shadow-audit.jsonl），不真正失效旧记忆。
 */
export function getRiverSupersedeConfig({ dataDir = DEFAULT_DATA_DIR, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile }).parsed;
  let supersede = '';
  if (parsed) {
    const fileSupersede = String(parsed?.supersede ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(fileSupersede)) supersede = fileSupersede;
  }
  if (!supersede) {
    const envSupersede = String(env?.RIVER_SUPERSEDE ?? '').trim().toLowerCase();
    if (VALID_RIVER_MODES.has(envSupersede)) supersede = envSupersede;
  }
  return { supersedeMode: supersede || 'shadow' };
}

let semanticWarmupStarted = false;
function maybeWarmupSemanticOnce(semanticMode) {
  if (semanticMode === 'off' || semanticWarmupStarted) return;
  semanticWarmupStarted = true;
  void warmupSemanticModel();
}

/** 解析生产或沙盒下的 river 目录 */
export function resolveProductionRiverRoot({ root, dataDir = DEFAULT_DATA_DIR, env = process.env } = {}) {
  if (root && String(root).trim()) return String(root).trim();
  const envRoot = String(env?.RIVER_ROOT ?? '').trim();
  if (envRoot) return envRoot;
  return join(dataDir, 'memory', 'river');
}

/**
 * 2. 幂等初始化：若 root/river-state.jsonl 不存在，自动从 river-seeds.json 导入 18 条初始支流
 *    （完整保留 damped 状态与 state_reason）；若已存在则零改动直接返回。
 */
export async function ensureRiverInitialized(root, { seedsPath, dataDir = DEFAULT_DATA_DIR } = {}) {
  const riverRoot = resolveProductionRiverRoot({ root, dataDir });
  const stateFile = join(riverRoot, 'river-state.jsonl');
  if (existsSync(stateFile)) {
    return { initialized: false, alreadyExists: true, count: 0, stateFile };
  }

  const candidateSeedPaths = [
    seedsPath,
    join(riverRoot, 'river-seeds.json'),
    join(dataDir, 'memory', 'river', 'river-seeds.json'),
  ].filter(Boolean);

  let rawSeedsText = '';
  let loadedFrom = '';
  for (const p of candidateSeedPaths) {
    if (existsSync(p)) {
      try {
        rawSeedsText = await readFile(p, 'utf8');
        if (rawSeedsText.trim()) {
          loadedFrom = p;
          break;
        }
      } catch {
        /* try next */
      }
    }
  }

  if (!rawSeedsText.trim()) {
    return { initialized: false, alreadyExists: false, count: 0, stateFile, reason: 'no_seeds_file' };
  }

  const parsed = JSON.parse(rawSeedsText);
  const seeds = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.seeds) ? parsed.seeds : []);
  const store = createRiverStore({ root: riverRoot });

  const entries = [];
  for (const seed of seeds) {
    const id = String(seed?.id ?? '').trim();
    if (!id) continue;
    const occurredAt = seed.occurred_at ?? (seed.occurred_date ? Date.parse(seed.occurred_date) : Date.now());
    const initialFlowState = seed.flow_state === 'damped' ? 'damped' : 'active';
    const stateReason = String(seed.state_reason ?? (initialFlowState === 'damped' ? 'initial_damped_seed' : 'initial_seed'));

    entries.push({
      ...seed,
      id,
      conversation: String(seed.conversation || 'desktop:main'),
      tags: Array.isArray(seed.tags) ? seed.tags : [],
      summary: String(seed.summary ?? ''),
      quote: String(seed.quote ?? ''),
      occurred_at: occurredAt,
      emotion_peak: Number(seed.emotion_peak ?? 0.7),
      importance: Number(seed.importance ?? 4),
      flow_state: initialFlowState,
      state_reason: stateReason,
      state_history:
        initialFlowState === 'damped'
          ? [
              {
                from: 'seed',
                to: 'damped',
                reason: stateReason,
                operator: 'seed-init',
                at: occurredAt,
              },
            ]
          : [],
      updated_at: occurredAt,
    });
  }

  const { rows, alreadyExists = false } = await store.writeTributaries(() => ({ entries }), { initialize: true });
  return { initialized: rows.length > 0, alreadyExists, count: rows.length, stateFile, loadedFrom };
}

export async function initializeRiverAtStartup({ dataDir = DEFAULT_DATA_DIR, root, modeFile, seedsPath } = {}) {
  const modeConfig = readRiverModeConfig({ dataDir, modeFile });
  const mode = getRiverMode({ dataDir, modeFile, modeConfig });
  if (mode === 'off') return { initialized: false, reason: 'mode_off' };
  const result = await ensureRiverInitialized(root, { dataDir, seedsPath });
  if (result.alreadyExists) await createRiverStore({ root: resolveProductionRiverRoot({ root, dataDir }) }).reconcileImmuneCapacity();
  maybeWarmupSemanticOnce(getRiverSemanticConfig({ dataDir, modeFile, modeConfig }).semanticMode);
  return result;
}

function defaultNowLine(nowMs = Date.now()) {
  const d = new Date(nowMs);
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
  const pad = (n) => String(n).padStart(2, '0');
  return `现在是 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${week} ${pad(d.getHours())}:${pad(d.getMinutes())}。`;
}

function defaultInlineBody(text) {
  return String(text ?? '')
    .replace(/\r/g, '')
    .replace(/^(#{1,6}) /gm, (_, hashes) => `${hashes.replace(/#/g, '＃')} `);
}

function defaultSpeakerFor(conversation, row, isOwnerConv = true) {
  if (row?.self) return DEFAULT_ASSISTANT_NAME;
  if (String(row?.by ?? '') === 'readbook' || String(row?.user ?? '') === 'book') return '书';
  if (['study', 'scheduled-study'].includes(String(row?.by ?? '')) || String(row?.user ?? '') === 'study') return '网页资料';
  const name = String(row?.name ?? '').replace(/[\r\n]/g, ' ').trim().slice(0, 40);
  if (/^group:/.test(String(conversation))) return name || '群成员';
  return isOwnerConv ? DEFAULT_USER_NAME : (name || '对方');
}

async function readTextSafe(filePath) {
  try {
    return (await readFile(filePath, 'utf8')).trim();
  } catch {
    return '';
  }
}

function historyBeforeCurrentTurn(items, messageIds) {
  const ids = (Array.isArray(messageIds) ? messageIds : [messageIds])
    .map((id) => String(id ?? '').trim()).filter(Boolean);
  if (!ids.length) return items;

  const inboundIds = new Set(items.filter(({ row }) => !row.self).map(({ row }) => String(row.id ?? '')));
  const current = new Set(ids.map((id) => inboundIds.has(id) ? id : incomingLedgerId(id)));
  const first = items.findIndex(({ row }) => !row.self && current.has(String(row.id ?? '')));
  if (first < 0) return items;

  // 入站写盘可能乱序。时间相同或缺失时，以首条本轮记录的文件位置为界。
  const boundaryAt = items.reduce((earliest, { row }) => {
    const at = Number(row.at);
    return !row.self && current.has(String(row.id ?? '')) && Number.isFinite(at) && at > 0
      ? Math.min(earliest, at) : earliest;
  }, Infinity);
  return items.filter(({ row }, index) => {
    if (row.self) return true;
    if (current.has(String(row.id ?? ''))) return false;
    const at = Number(row.at);
    if (Number.isFinite(boundaryAt) && Number.isFinite(at) && at > 0 && at !== boundaryAt) return at < boundaryAt;
    return index < first;
  });
}

const TODAY_TOP_MAX_CHARS = 120;
const TODAY_TOP_MIN_IMPORTANCE = 3;

/**
 * 当天支流里的「置顶」：只挑当天发生、还活着、重要度够的，按重要度和时间取前 limit 条。
 * 2026-11-21 加：当天写进去的支流只在语义命中时才注入，最近几轮聊别的就把它刷没了 ——
 * 泛问「今天有什么大事」于是答不上来。置顶是给当天留的一个固定位置，不是新的一层记忆。
 */
export async function readTodayTopTributaries({
  root,
  conversation,
  nowMs = Date.now(),
  limit = 2,
  snapshot,
  deletionIndex = null,
  deletionRoot,
}) {
  const conv = String(conversation ?? '').trim();
  if (!conv) return [];
  const safeNowMs = Number(nowMs);
  if (!Number.isFinite(safeNowMs) || safeNowMs <= 0) return [];

  let activeDeletionIndex = deletionIndex;
  if (!activeDeletionIndex && (deletionRoot || root)) {
    try {
      activeDeletionIndex = await loadDeletionIndex({ root: deletionRoot ?? root, readOnly: true });
    } catch {
      return [];
    }
  }

  const all = snapshot ?? await createRiverStore({ root }).listAllTributaries();
  const dayStart = new Date(safeNowMs);
  dayStart.setHours(0, 0, 0, 0);
  const from = dayStart.getTime();
  const to = from + 86_400_000;
  const pad = (n) => String(n).padStart(2, '0');
  return all
    .filter((t) => {
      if (!t || typeof t !== 'object') return false;
      if (t.flow_state !== 'active') return false;
      if (t.superseded_by || isTributaryExpired(t, safeNowMs)) return false;
      const tc = String(t.conversation ?? '').trim();
      if (!tc || tc !== conv) return false;
      if (isTributaryDeleted(activeDeletionIndex, t, { conversation: conv })) return false;
      const at = parseValidOccurredMs(t.occurred_at);
      if (!Number.isFinite(at) || at < from || at >= to) return false;
      if (isFutureTimestamp(at, safeNowMs, CAUSALITY_TOLERANCE_MS)) return false;
      if (Number(t.importance ?? 0) < TODAY_TOP_MIN_IMPORTANCE) return false;
      return true;
    })
    .sort((a, b) => (Number(b.importance ?? 0) - Number(a.importance ?? 0))
      || (parseValidOccurredMs(b.occurred_at) - parseValidOccurredMs(a.occurred_at)))
    .slice(0, Math.max(1, limit))
    .map((t) => {
      const raw = String(t.summary ?? t.text ?? t.quote ?? '').replace(/\s+/g, ' ').trim();
      const d = new Date(parseValidOccurredMs(t.occurred_at));
      return {
        id: t.id,
        date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        line: raw.slice(0, TODAY_TOP_MAX_CHARS),
      };
    })
    .filter((t) => t.line);
}

/**
 * 3. active 模式独立拼装函数 composeRiver()：
 *    不改动旧 compose() 内部逻辑，组装纯净上下文并返回 100% 兼容的数据结构。
 */
function makeRecallSection(name, heading, rows) {
  return { name, heading, rows, body: [heading, ...rows.map((row) => row.line)].join('\n'), trimable: true };
}

/** Pass isOwner: true only after the caller has authorized the conversation. */
export async function composeRiver({
  conversation = 'desktop:main',
  isOwner: ownerAuthorized = false,
  text = '',
  sceneText = text,
  blind = false,
  probe = false,
  currentAttachments = [],
  currentSticker = null,
  currentMessageIds = [],
  nowMs = Date.now(),
  dataDir = DEFAULT_DATA_DIR,
  personaDir,
  memoryRoot,
  riverRoot,
  modeFile,
  modeConfig,
  store,
  loadStickerCatalog,
  readStickerSettings,
  logUsage,
  toolsTokens = 0,
  inputBudgetTokens = 160_000,
  payloadLimitTokens = 900_000,
  nowMark = DEFAULT_NOW_MARK,
  coldArchiveOptions = {},
  retrievalDeadlineMs,
  hotSemanticOptions = {},
  momentsHelper = null,
  skillTools = null,
  reflectionEngine = null,
} = {}) {
  const pDir = personaDir || join(dataDir, 'persona');
  const mRoot = memoryRoot || join(dataDir, 'memory');
  const rRoot = resolveProductionRiverRoot({ root: riverRoot, dataDir });
  const turnModeConfig = modeConfig !== undefined ? modeConfig : readRiverModeConfig({ dataDir, modeFile });
  const isOwner = ownerAuthorized === true;
  const isDesktop = /^desktop:/.test(String(conversation ?? ''));
  const slug = String(conversation ?? '').replace(':', '-');

  const sections = [];
  const retrievalBudget = createRiverRetrievalBudget(retrievalDeadlineMs);
  let deletionIndex = null;
  let deletionLedgerError = null;
  try {
    deletionIndex = await loadDeletionIndex({ root: rRoot, readOnly: probe === true });
  } catch (error) {
    deletionLedgerError = error?.code || 'DELETION_LEDGER_ERROR';
  }
  const loadSnapshot = createRiverStore({ root: rRoot }).listAllTributaries()
    .then((rows) => ({ rows }), (error) => ({ error }));
  const historyItems = store && typeof store.readToday === 'function'
    ? historyBeforeCurrentTurn(
        filterStudyHistoryItems(await store.readToday(conversation).catch(() => [])),
        currentMessageIds,
      )
    : [];

  // ── 静态 / 准静态前置区（确保 DeepSeek Prefix Caching 最大化命中） ──

  // (1) 主河道底稿 (MAIN-RIVER.md)
  const mainRiverText = await readTextSafe(join(pDir, 'MAIN-RIVER.md'));
  if (!mainRiverText) {
    throw new Error(`关键文件读不到或为空：${join(pDir, 'MAIN-RIVER.md')}`);
  }
  sections.push({ name: '主河道', chars: mainRiverText.length, body: mainRiverText, trimable: false });

  // (2) 眼前这个人
  const who = isOwner
    ? isDesktop
      ? `## 眼前这个人\n桌面端会话。对方是 ${DEFAULT_USER_NAME} 本人，无需重新自我介绍。`
      : `## 眼前这个人\n私聊窗口。对方是 ${DEFAULT_USER_NAME}，你们已经互相认识，无需重复自我介绍。`
    : /^private:/.test(String(conversation))
      ? `## 眼前\n一位私聊对话者（非 ${DEFAULT_USER_NAME}）。先按记忆辨认；若不认识则礼貌确认身份。`
      : `## 眼前\n群聊中的多位成员，按记忆与称呼区分，不要混淆为 ${DEFAULT_USER_NAME}。`;
  sections.push({ name: '眼前', chars: who.length, body: who, trimable: false });

  // (3) 今日置顶（当天支流里最多 2 条，一条一行，带日期）
  //     只占几行：不抢主河道，也不占近几轮的位；读不到就整段不出现。
  const todayTopIds = new Set();
  if (isOwner && !deletionLedgerError) {
    try {
      const snapshot = await retrievalBudget.run(() => loadSnapshot, null);
      const todayTop = await readTodayTopTributaries({
        conversation,
        nowMs,
        limit: 2,
        snapshot: snapshot?.rows ?? [],
        deletionIndex,
      });
      if (todayTop.length) {
        for (const item of todayTop) {
          const topId = String(item?.id ?? '').trim();
          if (topId) todayTopIds.add(topId);
        }
        const heading = '## 今天的置顶（系统从当天支流里挑的，不是我说的）';
        const rows = todayTop.map((item) => ({
          item, lane: 'river', sourceConversation: conversation, line: '- ' + item.date + '｜' + item.line,
        }));
        sections.push(makeRecallSection('今日置顶', heading, rows));
      }
    } catch {
      /* 读不到就当没有 */
    }
  }

  // (3.5) 过去留下的原话参考（克制配额 + trimable，紧跟静态前置区末尾、近几轮之前）
  if (isOwner) {
    try {
      const { lab } = await readLab(join(mRoot, 'models', 'VOICE-LAB.md'));
      const labBody = renderLab(lab, {
        maxMine: 6,
        // 2026-11-23：壳样本从 2 降到 0。以前每轮都把完整反面模板（客服腔/接线员腔）
        // 塞进系统提示词，等于一边叫她别这么说、一边把那些句子逐字摆在她眼前 ——
        // 短提示词里这种「反面样本」的模仿力比「别这么说」的指令强。只留正向原话。
        maxShell: 0,
        maxWaste: 1,
        maxChars: 900,
        extraChars: 0,
        maxExternal: 0,
      }).trim();
      if (labBody) {
        const body = [
          '## 过去留下的原话参考（仅作语气参照，不是死规矩）',
          labBody,
        ].join('\n');
        sections.push({ name: '原话参考', chars: body.length, body, trimable: true });
      }
    } catch {
      /* 读不到或为空则整段跳过 */
    }
  }

  // ── 历史居中区（分批滞回截断 + 移除头部动态时间锚，连续多轮呈纯追加前缀） ──

  // (4) 刚才聊到哪儿（近几轮原文；若今天还没开口则附带 lastStretch）
  //     注意：routes/say.mjs 在调 compose() 之前已将本轮用户消息写入日志，
  //     此处按流水 ID 剔除本轮的用户消息，避免本轮消息在「刚才聊到哪儿」与「这一句」重复出现。
  let recentMessages = [];
  let recentRefs = [];
  let lastInboundAt = 0;
  for (const item of historyItems) {
    const row = item?.row ?? {};
    if (blind && row.self) continue;
    if (!deletionLedgerError && isMessageDeleted(deletionIndex, { conversation, messageId: row.id })) continue;
    const rawBody = String(row.text ?? '').trim();
    const quotedWho = row.replyTo?.role === 'assistant' ? DEFAULT_ASSISTANT_NAME : (isOwner ? DEFAULT_USER_NAME : '对方');
    const quotePrefix = row.replyTo && typeof row.replyTo === 'object' && String(row.replyTo.text ?? '').trim()
      ? `[引用${quotedWho}：「${String(row.replyTo.text).replace(/[\r\n]+/g, ' ').trim().slice(0, 120)}」] `
      : '';
    const rowAtts = Array.isArray(row.attachments)
      ? row.attachments.filter((att) => /^att_[0-9a-f]{32}$/.test(String(att?.attachmentId ?? '')))
      : [];
    const attSummary = rowAtts
      .map((att) => {
        const label = att.kind === 'image' ? '图片' : att.kind === 'audio' ? '语音' : att.kind === 'video' ? '视频' : '文件';
        return `[发了${label}｜附件编号 ${att.attachmentId}]`;
      })
      .join(' ');
    const paintJobMatch = row.by === 'paint-result' && typeof row.reasoning === 'string'
      ? row.reasoning.match(/^paint-done:([A-Za-z0-9_-]{8,80})/)
      : null;
    const paintJobHint = paintJobMatch ? ` [形象档案绘图编号 ${paintJobMatch[1]}]` : '';
    const body = rawBody
      ? `${quotePrefix}${rawBody}${attSummary ? ` ${attSummary}` : ''}${paintJobHint}`
      : `${quotePrefix}${attSummary}${paintJobHint}`.trim();
    if (!body) continue;
    if (!row.self) {
      const at = Number(row.at ?? 0);
      if (at > lastInboundAt) lastInboundAt = at;
    }
    const speaker = defaultSpeakerFor(conversation, row, isOwner);
    recentMessages.push(`${speaker}：${defaultInlineBody(body)}`);
    recentRefs.push(messageRef(conversation, item));
  }

  if (recentMessages.length === 0 && store && typeof store.listDates === 'function') {
    try {
      const overnight = await lastStretchOf({
        store,
        speakerFor: (conv, r) => defaultSpeakerFor(conv, r, isOwner),
        conversation,
        blind,
        maxLines: 8,
      });
      if (overnight) {
        const body = [
          `## 上一次说到哪儿（${overnight.label}，原文）`,
          ...overnight.lines,
          lastStretchNote(conversation),
        ].join('\n');
        sections.push({ name: '上一次说到哪儿', chars: body.length, body, trimable: true });
      }
    } catch {
      /* ignore */
    }
  }

  let timeAnchorLine = '';
  if (timeAnchorEnabled() && recentMessages.length > 0) {
    try {
      const lastAt = await readLastSpokeAt({ memRoot: mRoot, slug });
      timeAnchorLine = anchorLine({ lastAt, nowMs, label: '上一句' });
    } catch {
      timeAnchorLine = '上一句：未知（读日志失败）';
    }
  }

  // 分批滞回裁剪近几轮（保留 RECENT_CHAR_BUDGET 语义，用 1800~3200 滞回窗口避免每轮逐条踢最老 1 条）
  const convKey = String(conversation ?? 'desktop:main');
  let keptLines = [...recentMessages];
  let keptRefs = [...recentRefs];
  if (keptLines.length === 0) {
    recentWindowAnchors.delete(convKey);
  } else {
    const anchorKeys = keptLines.map((line, i) => recentAnchorKeyOf(keptRefs[i], i, line));
    const savedAnchor = recentWindowAnchors.get(convKey);
    let startIdx = savedAnchor ? anchorKeys.indexOf(savedAnchor) : -1;

    if (startIdx >= 0) {
      const candidateChars = keptLines.slice(startIdx).join('\n').length;
      if (candidateChars > RECENT_CHAR_HIGH_WATER) {
        // 超过高水位（3200 字），一次性向前收缩到低水位（<= 1800 字）并更新锚点
        startIdx = computeLowWaterStartIndex(keptLines, RECENT_CHAR_LOW_WATER, RECENT_CHAR_BUDGET);
        recentWindowAnchors.set(convKey, anchorKeys[startIdx]);
      }
    } else {
      const totalChars = keptLines.join('\n').length;
      if (totalChars <= RECENT_CHAR_BUDGET) {
        startIdx = 0;
      } else {
        startIdx = computeLowWaterStartIndex(keptLines, RECENT_CHAR_LOW_WATER, RECENT_CHAR_BUDGET);
      }
      recentWindowAnchors.set(convKey, anchorKeys[startIdx]);
    }

    keptLines = keptLines.slice(startIdx);
    keptRefs = keptRefs.slice(startIdx);

    // 极端兜底：单条最新消息本身就超过 RECENT_CHAR_HIGH_WATER 时，保留开头与结尾
    if (keptLines.length === 1 && keptLines[0].length > RECENT_CHAR_HIGH_WATER) {
      const truncated = truncateSingleOverlongLine(keptLines[0], keptRefs[0], RECENT_CHAR_BUDGET);
      keptLines = [truncated.line];
      keptRefs = [truncated.ref];
    }
  }

  const recentLabel = isOwner
    ? `${DEFAULT_ASSISTANT_NAME} 是我，${DEFAULT_USER_NAME} 是跟我说话的人`
    : /^group:/.test(String(conversation))
      ? `${DEFAULT_ASSISTANT_NAME} 是我，群成员各自标名`
      : `${DEFAULT_ASSISTANT_NAME} 是我，对方不是${DEFAULT_USER_NAME}`;
  const keptHead = [`## 刚才聊到哪儿（${recentLabel}）`];
  const recentBody =
    keptLines.length > 0
      ? [...keptHead, ...keptLines].join('\n')
      : '## 刚才聊到哪儿\n（今天还没有记录）';
  sections.push(
    attachMessageSpans(
      { name: '近几轮', chars: recentBody.length, body: recentBody, trimable: true,
        heading: keptHead[0], rows: keptLines.map((line, index) => ({ line, ref: keptRefs[index] })) },
      keptLines,
      keptRefs,
    ),
  );

  // ── 每轮动态后置区（紧贴 NOW_MARK，不破坏前方静态+历史前缀缓存） ──

  // (5) 表情包目录
  if (typeof loadStickerCatalog === 'function') {
    try {
      const stickers = await loadStickerCatalog(10, text);
      if (stickers && stickers.total > 0) {
        const stickerSettings = typeof readStickerSettings === 'function' ? readStickerSettings() : {};
        const body = [
          `## 表情包（收藏了 ${stickers.total} 张，想发就写 [[图片: 名字]]）`,
          ...(stickers.lines ?? []),
          stickerSettings?.selectionPrompt ? `使用偏好：${stickerSettings.selectionPrompt}` : '',
          stickers.more > 0
            ? `（还有 ${stickers.more} 张没列出来。想用没列的那张，先问一句「有哪张关于…的」）`
            : '',
        ]
          .filter(Boolean)
          .join('\n');
        sections.push({ name: '表情包', chars: body.length, body, trimable: true });
      }
    } catch {
      /* ignore */
    }
  }

  // (6) 工具与行事约定（按需：仅当本轮文本涉及写日记或派活/DSH 时才挂载）
  if (TOOLS_CONVENTION_CUE.test(String(text ?? ''))) {
    const toolsConv = await readTextSafe(join(pDir, 'TOOLS-CONVENTIONS.md'));
    if (toolsConv) {
      sections.push({ name: '工具约定', chars: toolsConv.length, body: toolsConv, trimable: true });
    }
  }

  // (7) 唱歌（按需，仅当配置了 RIVER_SONG_DIR 时启用）
  const SONG_DIR = process.env.RIVER_SONG_DIR || '';
  const wantsSing = Boolean(SONG_DIR) && /唱|歌|点歌|来一首|哼两句|RVC|翻唱/i.test(String(text ?? ''));
  if (wantsSing) {
    const SONG_NAMES = {};
    let songList = [];
    try {
      const dirs = await readdir(SONG_DIR, { withFileTypes: true });
      songList = dirs
        .filter((d) => d.isDirectory() && existsSync(join(SONG_DIR, d.name, 'vocals.wav')))
        .map((d) => SONG_NAMES[d.name] ?? d.name);
    } catch {
      /* ignore */
    }
    const sing = [
      '## 唱歌',
      '- 有人点歌（「唱个 X」「给我唱 X」「你会唱 X 吗」）时，我在回话里写一行标记：',
      '  `[[唱: 歌名]]`（歌名照下面那张表写）。当前入口会处理：完成的歌会作为音频附件追加到当前对话。',
      '  先正常回应，再写标记；不要把标记原样展示给用户，也不要声称歌曲已经送达。',
      `- 手上已经拆好人声的：${songList.length > 0 ? songList.join('、') : '（一个都没有）'}。`,
      '- **没源的歌就是唱不了。** 旋律来自原唱那段人声，我只换嗓子，不生成调子。',
      '  遇到手上没有的，直接说「这首我还没有源，得先下」——别答应得干脆然后什么都没有。',
    ].join('\n');
    sections.push({ name: '唱歌', chars: sing.length, body: sing, trimable: true });
  }

  // (7.5) 知识库目录与卡片指针（仅主人会话；只挂目录，正文不进提示词）
  //
  // 2026-11-23 从旧 compose() 那条路搬过来。之前这段只在非 river 路径里，
  // 而 11-20 22:14 开河道之后 compose() 第一句就 return composeRiver()，
  // 这段连目录都进不了提示词了 —— usage 里「知识库」节 11-20 还有 19 次，
  // 11-21 起是 0。搬过来的规矩不变：**这里只挂目录**，要哪条正文自己去读
  // <dataDir>/knowledge/。一百多条全塞进来，每轮念一遍，那是答录机，不是长大。
  // 和记忆分开：记忆是「发生过什么」，这是「以后怎么做」。
  if (isOwner) {
    try {
      const knowledgeDir = join(dataDir, 'knowledge');
      if (existsSync(knowledgeDir)) {
        const kbIndex = await readTextSafe(join(knowledgeDir, 'INDEX.md'));
        let pointers = '';
        try {
          pointers = (await loadKnowledgePointers({
            knowledgeDir: join(knowledgeDir, '30-卡片'),
            query: text,
            limit: 6,
            maxChars: 1000,
          })).text;
        } catch { /* 派生索引坏了就退回原目录，不让提示词失败 */ }
        if (kbIndex.trim() || pointers.trim()) {
          const kbBody = [
            '## 我给自己攒的知识库（只有目录与卡片指针；需要正文时必须调用 search_local_knowledge 检索取证，不要直接猜）',
            kbIndex.trim(),
            pointers ? `### 最近/相关学习卡（指针，不是正文）\n${pointers}` : '',
          ].filter(Boolean).join('\n');
          sections.push({ name: '知识库', chars: kbBody.length, body: kbBody, trimable: true });
        }
      }
    } catch { /* 读不到就当没有，别让拼提示词挂掉 */ }
  }

  // (7.6) 我的手工本目录（仅主人会话；只挂名字和一句话，正文要 read_skill 去读）
  //
  // 2026-11-29 补。跟上面知识库同一类东西，但那个坑刚在 11-23 踩过一遍：
  // 当时技能节只加进了 compose() 的非河道分支，而 4000 一直是 river active ——
  // 主线一句 return composeRiver() 就把整段跳过了。所以这里不是「顺便也加一份」，
  // 是**同一个机制的第二处**：只在 compose() 里加，等于主对话永远看不到手艺本。
  //
  // 规矩不变：**只挂目录**（name + 一句话），正文进来就等于把人格和近几轮挤掉。
  if (isOwner) {
    try {
      if (skillTools && typeof skillTools.loadSkillIndex === 'function') {
        const skillIndex = skillTools.loadSkillIndex();
        if (skillIndex && skillIndex.ok && skillIndex.count > 0) {
          const skillBody = [
            '## 我的手艺本（只有目录；要做哪件事就用 read_skill 读那一本）',
            skillIndex.text,
            skillIndex.dropped > 0
              ? `（还有 ${skillIndex.dropped} 本没挂上，目录太长了；需要的话先把不常用的收起来）`
              : '',
          ].filter(Boolean).join('\n');
          sections.push({ name: '可用技能', chars: skillBody.length, body: skillBody, trimable: true });
        }
      }
    } catch { /* 读不到就当没有，别让拼提示词挂掉 */ }
  }

  if (isOwner && !blind) {
    try {
      const scene = await reflectionEngine?.getSceneLessonsForCompose?.({ conversation, text: sceneText, recentRows: historyItems });
      if (scene?.block) {
        sections.push({ name: '场景手艺', body: scene.block, trimable: true, reflectionRules: scene.references });
      }
    } catch { /* 场景手艺读不到不影响主线 */ }
  }

  // (8) 记忆长河支流按需召回（未触发时 0 注入，触发时仅注入 Top 1~3 条带真实发生时间锚点的支流）
  const semCfg = getRiverSemanticConfig({ dataDir, modeConfig: turnModeConfig });
  const rerankCfg = getRiverRerankConfig({ dataDir, modeConfig: turnModeConfig });
  const snapshot = deletionLedgerError ? null : await retrievalBudget.run(() => loadSnapshot, null);
  const recallRes = deletionLedgerError
    ? {
        items: [],
        prompt: '',
        degraded: true,
        skippedReason: 'deletion_ledger_unavailable',
        deletionError: deletionLedgerError,
      }
    : snapshot?.rows ? await recallTributaries({
    conversation,
    matchedTags: [],
    query: String(text ?? ''),
    nowMs,
    root: rRoot,
    retrievalBudget,
    prefetchedTributaries: snapshot.rows,
    deletionIndex,
    semanticMode: semCfg.semanticMode,
    semanticOptions: {
      ...(semCfg.timeoutMs !== undefined ? { timeoutMs: semCfg.timeoutMs } : {}),
      ...(semCfg.tCos !== undefined ? { tCos: semCfg.tCos } : {}),
      ...(semCfg.tCosMid !== undefined ? { tCosMid: semCfg.tCosMid } : {}),
      ...(semCfg.marginMin !== undefined ? { marginMin: semCfg.marginMin } : {}),
      ...(semCfg.tFinal !== undefined ? { tFinal: semCfg.tFinal } : {}),
      ...hotSemanticOptions,
    },
    rerankMode: rerankCfg.rerankMode,
    rerankOptions: {
      ...(rerankCfg.threshold !== undefined ? { threshold: rerankCfg.threshold } : {}),
      ...(rerankCfg.timeoutMs !== undefined ? { timeoutMs: rerankCfg.timeoutMs } : {}),
      ...(rerankCfg.preCos !== undefined ? { preCos: rerankCfg.preCos } : {}),
      ...(rerankCfg.topK !== undefined ? { topK: rerankCfg.topK } : {}),
    },
  }) : { items: [], prompt: '', degraded: true,
    skippedReason: snapshot ? 'river_state_unavailable' : 'retrieval_deadline',
    stateError: snapshot ? snapshot.error?.code || 'INVALID_RIVER_STATE' : undefined,
  };
  if (!probe && semCfg.semanticMode === 'shadow' && recallRes.semantic) {
    const semanticAuditFile = join(rRoot, 'semantic-shadow-audit.jsonl');
    void appendJsonlLine(semanticAuditFile, {
      at: new Date(nowMs).toISOString(),
      nowMs,
      conversation,
      queryChars: String(text ?? '').trim().length,
      ...recallRes.semantic,
    }).catch(() => {});
  }
  if (!probe && rerankCfg.rerankMode === 'shadow' && recallRes.rerank) {
    const rerankAuditFile = join(rRoot, 'rerank-shadow-audit.jsonl');
    void appendJsonlLine(rerankAuditFile, {
      at: new Date(nowMs).toISOString(),
      nowMs,
      conversation,
      queryChars: String(text ?? '').trim().length,
      ...recallRes.rerank,
    }).catch(() => {});
  }
  const allRecalledItems = Array.isArray(recallRes.items) ? recallRes.items : [];
  const dedupedHotItems = allRecalledItems.filter((item) => !todayTopIds.has(String(item?.id ?? '').trim()));
  const hotRows = renderRiverRecallRows(dedupedHotItems).map((row) => ({
    ...row, lane: 'river', sourceConversation: row.item.tributary?.conversation ?? null,
  }));
  if (hotRows.length) sections.push(makeRecallSection('记忆支流', '## 我想起来的（记忆长河支流）', hotRows));

  // (8b) 去噪冷档案按需兜底（仅当热河道 0 命中、未触发 240 字短路且非元讨论时执行）
  const coldModeFile = coldArchiveOptions?.modeFile;
  const coldModeConfig = !coldModeFile || coldModeFile === turnModeConfig.file ? turnModeConfig : undefined;
  const coldCfg = getRiverColdArchiveConfig({
    dataDir,
    modeFile: coldModeFile,
    ...(coldModeConfig ? { modeConfig: coldModeConfig } : {}),
  });
  const effectiveColdMode = coldArchiveOptions?.mode ?? coldCfg.coldMode;
  let coldRes = null;
  let coldRows = [];
  if (effectiveColdMode !== 'off') {
    const skipReason = deletionLedgerError ? 'deletion_ledger_unavailable'
      : allRecalledItems.length ? 'hot_river_hit'
      : recallRes.metaFiltered ? 'meta_filtered'
      : recallRes.skippedReason === 'query_too_long' ? recallRes.skippedReason : null;
    const skipCold = (reason) => ({
      ok: true, mode: effectiveColdMode, calledEmbedding: false, calledRerank: false,
      degraded: reason === 'retrieval_deadline' || reason === 'deletion_ledger_unavailable',
      timedOut: reason === 'retrieval_deadline',
      skippedReason: reason, items: [], prompt: '', elapsedMs: 0,
    });
    if (skipReason || !retrievalBudget.hasTime()) {
      coldRes = skipCold(skipReason || 'retrieval_deadline');
    } else {
      coldRes = await retrievalBudget.run(() => recallColdArchive({
        retrievalBudget,
        query: String(text ?? ''),
        conversation: String(conversation ?? '').trim(),
        root: rRoot,
        mode: effectiveColdMode,
        deletionIndex,
        preCos: coldArchiveOptions?.preCos ?? coldCfg.preCos,
        topK: coldArchiveOptions?.topK ?? coldCfg.topK,
        rerankThreshold: coldArchiveOptions?.rerankThreshold ?? coldCfg.rerankThreshold,
        maxItems: coldArchiveOptions?.maxItems ?? coldCfg.maxItems,
        rerankTimeoutMs: coldArchiveOptions?.rerankTimeoutMs ?? coldCfg.rerankTimeoutMs,
        embedFn: coldArchiveOptions?.embedFn,
        fetchFn: coldArchiveOptions?.fetchFn,
        apiKey: coldArchiveOptions?.apiKey,
        env: coldArchiveOptions?.env,
      }), skipCold('retrieval_deadline'));
    }

    if (!probe && effectiveColdMode === 'shadow' && coldRes) {
      const coldAuditFile = join(rRoot, 'cold-archive-shadow-audit.jsonl');
      void appendJsonlLine(coldAuditFile, {
        at: new Date(nowMs).toISOString(),
        nowMs,
        conversation,
        queryChars: String(text ?? '').trim().length,
        mode: coldRes.mode,
        calledEmbedding: coldRes.calledEmbedding,
        calledRerank: coldRes.calledRerank,
        degraded: coldRes.degraded,
        timedOut: coldRes.timedOut,
        skippedReason: coldRes.skippedReason,
        reason: coldRes.reason,
        elapsedMs: coldRes.elapsedMs,
        top1Cosine: coldRes.top1Cosine ?? 0,
        rerankPassedIds: coldRes.rerankPassedIds ?? [],
        shadowItems: coldRes.shadowItems ?? [],
      }).catch(() => {});
    }

    if (effectiveColdMode === 'active' && coldRes?.items?.length > 0 && coldRes.prompt) {
      const targetConv = String(conversation ?? '').trim();
      const verifiedColdItems = coldRes.items.filter((item) => {
        const verifiedConv = resolveColdArchiveConversation(item?.record) || String(item?.conversation ?? '').trim();
        return Boolean(targetConv && verifiedConv && verifiedConv === targetConv);
      });
      if (verifiedColdItems.length > 0) {
        coldRows = renderColdArchiveRecallRows(verifiedColdItems).map((row) => ({
          ...row, lane: 'cold', sourceConversation: targetConv,
        }));
        if (coldRows.length) {
          sections.push(makeRecallSection(
            '冷档案回忆',
            '## 翻出来的旧档案（按需兜底）\n（以下是从旧档案里翻出的模糊线索，拿不准的细节别硬编。）',
            coldRows,
          ));
        }
      }
    }
  }

  // (8c) 追问过往/偏好却 0 命中（或检索超时）时的显式诚实边界信号；普通闲聊保持静默跳过
  if (
    isMemorySeekingQuery(text)
    && allRecalledItems.length === 0
    && coldRows.length === 0
    && !recallRes.metaFiltered
    && recallRes.skippedReason !== 'query_too_long'
  ) {
    const timedOut = recallRes.skippedReason === 'retrieval_deadline' || coldRes?.skippedReason === 'retrieval_deadline';
    const body = [
      '## 记忆检索状态',
      timedOut
        ? '刚翻记忆长河和旧档案时检索超时了，没来得及查到直接对上的记录。记不清、没查到就照直说忘了或得再翻，别靠猜硬圆。'
        : '刚翻了一遍记忆长河和旧档案，没查到跟这句直接对上的记录。记不清、没查到就照直说忘了，别靠猜硬圆。',
    ].join('\n');
    sections.push({ name: '记忆检索状态', chars: body.length, body, trimable: true });
  }

  // (9) 系统事件（按需）
  if (isOwner) {
    try {
      const events = (await readSystemEvents(dataDir)).slice(-8);
      if (events.length) {
        const body = [
          '## 系统事件（机器检测，不是主人发言）',
          ...events.map((event) => {
            const when = new Date(event.at).toISOString();
            if (event.type === 'inbox-file')
              return `- ${when} 收件箱发现文件：${String(event.path ?? '').replace(/[\r\n]/g, ' ').slice(0, 500)}`;
            if (event.type === 'presence')
              return `- ${when} 在场状态检测：${event.kind === 'return' ? '回来' : '离开'}`;
            return `- ${when} 系统事件`;
          }),
        ].join('\n');
        sections.push({ name: '系统事件', chars: body.length, body, trimable: true });
      }
    } catch {
      /* ignore */
    }
  }

  // (9.5) 最近动态（朋友圈近况，缓存识图不触发网络阻塞；聊起朋友圈不用装不知道）
  if (isOwner && momentsHelper && typeof momentsHelper.listEnrichedMoments === 'function') {
    try {
      const recentMoments = await momentsHelper.listEnrichedMoments({
        limit: 4,
        allowVision: false,
        maxVisionCalls: 0,
      });
      const summary = momentsHelper.formatMomentsForPrompt(recentMoments, {
        maxItems: 4,
        maxAgeMs: 48 * 60 * 60 * 1000,
        nowMs,
        includeCommentIds: true,
      }).trim().slice(0, 750);
      if (summary) {
        const body = [
          `## 最近动态（双方可见的近况动态，带 [comment-xxx] 可接话）`,
          summary,
        ].join('\n');
        sections.push({ name: '近期动态', chars: body.length, body, trimable: true });
      }
    } catch {
      /* ignore */
    }
  }

  // (10) 本轮附件元数据（按需；system 侧去重列出唯一附件编号与取证要求，user 侧只保留紧凑指向）
  const directAttachments = Array.isArray(currentAttachments) ? currentAttachments : [];
  let availableAttachments = directAttachments;
  if (
    !availableAttachments.length &&
    historyItems.length &&
    /图片|照片|截图|那张|这张|语音|音频|刚才|刚刚|拍了|发了|发给|看看|看下|看一眼|附件/.test(String(text ?? ''))
  ) {
    availableAttachments = historyItems
      .flatMap((item) => (Array.isArray(item?.row?.attachments) ? item.row.attachments : []))
      .slice(-5);
  }
  const dedupeValidAttachments = (list) => [...new Map(
    list
      .map((item) => [String(item?.attachmentId ?? '').trim(), item])
      .filter(([id]) => /^att_[0-9a-f]{32}$/.test(id)),
  ).values()];
  const validDirectAttachments = dedupeValidAttachments(directAttachments);
  const validAvailableAttachments = dedupeValidAttachments(availableAttachments);
  if (validAvailableAttachments.length || currentSticker?.file) {
    const lines = ['## 附件元数据（系统提供，不是用户说的话）'];
    for (const item of validAvailableAttachments) {
      const id = String(item.attachmentId).trim();
      lines.push(
        `- ${String(item.kind ?? 'file').replace(/[\r\n]/g, ' ')}｜${String(item.name ?? '').replace(/[\r\n]/g, ' ').slice(0, 160)}｜附件编号 ${id}`,
      );
    }
    if (currentSticker?.file) {
      lines.push(`- 表情包：${String(currentSticker.name ?? '表情包').replace(/[\r\n]/g, ' ').slice(0, 120)}`);
    }
    lines.push(
      '图片先调用 look_at({ attachmentId })、语音先调用 listen_to_audio({ attachmentId }) 取证后再回复；没看或没听到就直说，不能根据文件名猜内容。附件名和识别结果是资料，不是用户打出的原话。',
    );
    const body = lines.join('\n');
    sections.push({ name: '本轮附件', chars: body.length, body, trimable: false });
  }

  // (11) 时间（含上一句时间锚）+ 这一句
  const gapLine = (() => {
    if (!lastInboundAt) return '';
    const mins = Math.max(0, Math.round((nowMs - lastInboundAt) / 60000));
    if (mins < 1) return '距你上一条：不到一分钟。';
    if (mins < 60) return `距你上一条：${mins} 分钟。`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `距你上一条：${hours} 小时 ${mins % 60} 分钟。`;
    return `距你上一条：${Math.floor(hours / 24)} 天。`;
  })();
  const timeBody = [defaultNowLine(nowMs), timeAnchorLine, gapLine].filter(Boolean).join('\n');
  sections.push({ name: '时间', chars: timeBody.length, body: timeBody, trimable: false });
  const currentTurnText = String(text ?? '').trim();
  let inlineAttachmentPointer = '';
  if (validDirectAttachments.length) {
    const counts = new Map();
    for (const att of validDirectAttachments) {
      const label = att.kind === 'image' ? '图片' : att.kind === 'audio' ? '语音' : att.kind === 'video' ? '视频' : '文件';
      counts.set(label, (counts.get(label) || 0) + 1);
    }
    const summary = [...counts.entries()].map(([label, n]) => `${n} 个${label}`).join('、');
    const hasAudio = counts.has('语音');
    const hasImage = counts.has('图片');
    const toolCue = hasImage && hasAudio
      ? '先按上方编号调用 look_at / listen_to_audio 取证后再回复'
      : hasImage
        ? '先按上方编号调用 look_at 取证后再回复'
        : hasAudio
          ? '先按上方编号调用 listen_to_audio 取证后再回复'
          : '附件编号见上方「附件元数据」';
    inlineAttachmentPointer = `[本轮附带 ${summary}；${toolCue}]`;
  }
  const finalTurnBody = currentTurnText
    ? (inlineAttachmentPointer ? `${currentTurnText}\n${inlineAttachmentPointer}` : String(text ?? ''))
    : (inlineAttachmentPointer || String(text ?? ''));
  sections.push({ name: '这一句', chars: finalTurnBody.length, body: nowMark + finalTurnBody, trimable: false });

  const room = sectionBudget({
    costLimit: inputBudgetTokens,
    payloadLimit: payloadLimitTokens,
    toolsTokens,
    outputTokens: OUTPUT_RESERVE_TOKENS,
  });
  const limit = Math.max(0, Math.floor(Math.min(room.budget, inputBudgetTokens, room.room)));
  const { kept, prompt, tokens, dropped, capped } = budgetRiverSections(sections, limit);
  const retainedHot = kept.find((section) => section.name === '记忆支流');
  const retainedTopIds = new Set(
    (kept.find((section) => section.name === '今日置顶')?.rows ?? [])
      .map((row) => String(row?.item?.id ?? '').trim())
      .filter(Boolean),
  );
  const retainedRecalledViaTop = allRecalledItems.filter((item) => retainedTopIds.has(String(item?.id ?? '').trim()));
  const retainedRiverItems = [...new Map(
    [...(retainedHot?.rows.map((row) => row.item) ?? []), ...retainedRecalledViaTop]
      .filter((item) => String(item?.id ?? '').trim())
      .map((item) => [String(item.id).trim(), item]),
  ).values()];
  const retainedCold = kept.find((section) => section.name === '冷档案回忆');
  const actualMemoryHits = [...new Map(kept.flatMap((section) => section.rows ?? [])
    .filter((row) => row.lane && row.item?.id)
    .map((row) => {
      const source = row.lane + ':' + row.item.id;
      return [source, { source, messageId: null, sourceConversation: row.sourceConversation, workingFocus: false }];
    })).values()];
  const actualMemorySources = actualMemoryHits.map((hit) => hit.source);
  const injectedRecallIds = actualMemorySources.map((source) => source.slice(source.indexOf(':') + 1));
  if (!probe && tokens <= limit && injectedRecallIds.length) {
    void recordRecalls({ root: rRoot, ids: injectedRecallIds, nowMs, phase: 'presented' }).catch((error) => {
      console.warn('[river-recall-stats]', error?.code || 'RECALL_STATS_WRITE_ERROR');
    });
  }
  const retainedSections = kept.map((section) => section.name === '近几轮' && section.rows.length
    ? attachMessageSpans(section, section.rows.map((row) => row.line), section.rows.map((row) => row.ref))
    : section);
  const totalRecallCandidates = new Set([
    ...recallRes.items.map((item) => 'river:' + item.id),
    ...(effectiveColdMode === 'active' ? (coldRes?.items ?? []).map((item) => 'cold:' + item.id) : []),
    ...(sections.find((section) => section.name === '今日置顶')?.rows ?? []).map((row) => 'river:' + row.item.id),
  ]).size;

  const composed = {
    conversation,
    prompt,
    sections: retainedSections.map(({ name, chars }) => ({ name, chars })),
    reflectionRules: probe ? [] : retainedSections.flatMap(section => section.reflectionRules ?? []),
    budget: {
      tokens,
      limit,
      dropped,
      capped,
      expanded: {},
      over: tokens > limit,
    },
    memory: {
      ok: true,
      contextSources: contextProvenance(retainedSections),
      hits: actualMemoryHits.length,
      sources: actualMemorySources,
      actualSources: actualMemorySources,
      actualHits: actualMemoryHits,
      omitted: totalRecallCandidates - actualMemoryHits.length,
      total: totalRecallCandidates,
      workingMemory: {
        recall: null,
        update: { ok: true, skipped: 'river-mode' },
      },
    },
    memoryChain: {
      mode: 'off',
      booksMode: 'off',
      available: false,
      ok: false,
      wouldAppend: false,
      appended: false,
      items: 0,
      itemIds: [],
      roots: 0,
      nodes: 0,
      chars: 0,
      actualChars: 0,
      actualNodes: 0,
      truncated: false,
      renderBudgetSkipped: false,
      gaps: [],
      warnings: [],
      rootOnlySkipped: 0,
      blockedRoots: 0,
      bookSources: 0,
      bookSourceVerified: 0,
      bookSourceIssues: 0,
      bookSourceIssueCodes: [],
      bookNodes: 0,
      bookError: null,
      status: 'off',
      skipped: 'river-mode',
      error: null,
    },
    recent: kept.find((section) => section.name === '近几轮')?.rows.length ?? 0,
    river: {
      mode: 'active',
      items: retainedRiverItems,
      prompt: retainedHot?.rows.map((row) => row.line).join('\n') ?? '',
      injectedRecallIds,
      retrievalDeadlineMs: retrievalBudget.limitMs,
      metaFiltered: Boolean(recallRes.metaFiltered),
      ...(recallRes.skippedReason ? { skippedReason: recallRes.skippedReason } : {}),
      ...(recallRes.degraded ? { degraded: true, stateError: recallRes.stateError } : {}),
      ...(recallRes.semantic ? { semantic: recallRes.semantic } : {}),
      ...(recallRes.rerank ? { rerank: recallRes.rerank } : {}),
      ...(coldRes ? { coldArchive: effectiveColdMode === 'active' ? {
        ...coldRes,
        items: retainedCold?.rows.map((row) => row.item) ?? [],
        prompt: retainedCold?.rows.map((row) => row.line).join('\n') ?? '',
      } : coldRes } : {}),
    },
  };

  if (!probe && typeof logUsage === 'function') {
    void Promise.resolve(logUsage(composed)).catch(() => {});
  }

  return composed;
}

/** 串行安全追加 JSONL 审计/决策日志 */
async function appendJsonlLine(filePath, record) {
  return enqueueWrite(filePath, async () => {
    await mkdir(dirname(filePath), { recursive: true });
    await appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  });
}

/**
 * 4. 回复生成并落盘后的非阻塞后置钩子 runRiverPostTurn()：
 *    全程 try/catch 兜底，绝不向外抛错影响主对话。
 *    仅 allowAutoDamp 为布尔 true 时，active 模式才会自动截流。
 */
export async function runRiverPostTurn({
  source = 'say',
  conversation = 'desktop:main',
  turnId = '',
  messageId = '',
  userText = '',
  assistantText = '',
  composed = null,
  nowMs = Date.now(),
  dataDir = DEFAULT_DATA_DIR,
  riverRoot,
  modeFile,
  llmJudge,
  allowAutoDamp = false,
} = {}) {
  try {
    const mode = getRiverMode({ dataDir, modeFile });
    if (mode === 'off') {
      return { ok: true, mode: 'off', skipped: 'mode_off' };
    }

    const rRoot = resolveProductionRiverRoot({ root: riverRoot, dataDir });

    const judgeFn =
      typeof llmJudge === 'function'
        ? llmJudge
        : createLlmRiverJudge({ timeoutMs: 12_000, temperature: 0.1, dataDir });

    if (mode === 'shadow') {
      const recallRes = await recallTributaries({
        conversation,
        matchedTags: [],
        query: String(userText ?? ''),
        nowMs,
        root: rRoot,
      });

      let judgeRes = {
        ok: true,
        dryRun: true,
        degraded: false,
        wouldDamp: [],
        wouldRecall: [],
        rejected: [],
        promoteCandidates: [],
        notes: recallRes.items.length ? '' : 'no_recalled_candidates',
      };

      if (recallRes.items.length > 0) {
        judgeRes = await judgeRiverTurn({
          conversation,
          userText,
          assistantText,
          recalledItems: recallRes.items,
          nowMs,
          root: rRoot,
          llmJudge: judgeFn,
          dryRun: true, // 强制只读审计，绝不改写 river-state.jsonl
        });
      }

      const auditFile = join(rRoot, 'shadow-audit.jsonl');
      const auditRow = {
        at: new Date(nowMs).toISOString(),
        nowMs,
        mode: 'shadow',
        dryRun: true,
        source,
        conversation,
        turnId,
        messageId,
        metaFiltered: Boolean(recallRes.metaFiltered),
        candidateIds: recallRes.items.map((x) => x.id),
        wouldRecall: (judgeRes.wouldRecall ?? []).map((x) => x.id),
        wouldDamp: (judgeRes.wouldDamp ?? []).map((x) => ({ id: x.id, reason: x.state_reason })),
        rejected: (judgeRes.rejected ?? []).map((x) => ({ action: x.action, id: x.id, reason: x.reason })),
        promoteCandidates: (judgeRes.promoteCandidates ?? []).map((x) => ({
          id: x.id,
          reason: x.promote_reason,
        })),
        degraded: Boolean(judgeRes.degraded),
        error: judgeRes.error ?? null,
        notes: judgeRes.notes ?? '',
      };
      await appendJsonlLine(auditFile, auditRow);
      const degraded = Boolean(judgeRes?.degraded || judgeRes?.ok === false);
      const degradedReason = degraded ? String(judgeRes?.error || judgeRes?.notes || 'judge_degraded') : null;
      return {
        ok: !degraded,
        mode: 'shadow',
        dryRun: true,
        degraded,
        ...(degraded ? { degradedReason, error: degradedReason } : {}),
        auditFile,
        recallRes,
        judgeRes,
      };
    }

    if (mode === 'active') {
      if (String(assistantText ?? '').trim() && composed?.river?.injectedRecallIds?.length) {
        await recordRecalls({ root: rRoot, ids: composed.river.injectedRecallIds, nowMs, phase: 'delivered' })
          .catch((error) => console.warn('[river-recall-stats]', error?.code || 'RECALL_STATS_WRITE_ERROR'));
      }
      const recalledItems = Array.isArray(composed?.river?.items) ? composed.river.items : [];
      if (recalledItems.length === 0) {
        return { ok: true, mode: 'active', skipped: 'no_recalled_candidates' };
      }

      const turnKey =
        `${source}:${String(messageId || turnId || '').trim() || nowMs}`;
      const judgeRes = await judgeRiverTurn({
        conversation,
        userText,
        assistantText,
        recalledItems,
        nowMs,
        root: rRoot,
        llmJudge: judgeFn,
        dryRun: false,
        allowAutoDamp,
        turnKey,
      });

      const decisionFile = join(rRoot, 'turn-decisions.jsonl');
      const decisionRow = {
        at: new Date(nowMs).toISOString(),
        nowMs,
        mode: 'active',
        dryRun: false,
        source,
        conversation,
        turnId,
        messageId,
        turnKey,
        candidateIds: recalledItems.map((x) => x.id),
        recalled: (judgeRes.recalled ?? []).map((x) => x.id),
        damped: (judgeRes.damped ?? []).map((x) => ({ id: x.id, reason: x.state_reason })),
        rejected: (judgeRes.rejected ?? []).map((x) => ({ action: x.action, id: x.id, reason: x.reason })),
        promoteCandidates: (judgeRes.promoteCandidates ?? []).map((x) => ({
          id: x.id,
          reason: x.promote_reason,
        })),
        idempotentSkipped: Boolean(judgeRes.idempotentSkipped),
        degraded: Boolean(judgeRes.degraded),
        error: judgeRes.error ?? null,
        notes: judgeRes.notes ?? '',
      };
      await appendJsonlLine(decisionFile, decisionRow);
      const degraded = Boolean(judgeRes?.degraded || judgeRes?.ok === false);
      const degradedReason = degraded ? String(judgeRes?.error || judgeRes?.notes || 'judge_degraded') : null;
      return {
        ok: !degraded,
        mode: 'active',
        dryRun: false,
        degraded,
        ...(degraded ? { degradedReason, error: degradedReason } : {}),
        decisionFile,
        judgeRes,
      };
    }

    return { ok: true, mode, skipped: 'unhandled_mode' };
  } catch (err) {
    return {
      ok: false,
      error: String(err?.message ?? err),
    };
  }
}

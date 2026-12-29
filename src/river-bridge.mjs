/**
 * 记忆长河 V0.2 · 三档开关微创桥接模块 (river-bridge.mjs)
 *
 * 职责与护栏：
 *   1. getRiverMode()：优先读取 river-mode.json（容错解析，非法值回退），其次读 process.env.RIVER_MODE，
 *      默认返回 'off'，仅接受 'off' | 'shadow' | 'active'。
 *   2. ensureRiverInitialized(root)：幂等初始化——若 root/river-state.jsonl 不存在，自动从 river-seeds.json
 *      写入 18 条初始支流（保留 damped 状态与 state_reason），重复调用绝不重复写。
 *   3. composeRiver(...)：核心上下文组合（MAIN-RIVER.md + 眼前身份 + 今日置顶 + 近几轮原文与时间锚 +
 *      recallTributaries 命中支流 + 冷档案按需兜底 + 附件/系统事件 + 当前时间与 NOW_MARK）+
 *      可插拔 sectionProviders 扩展点，返回结构 100% 兼容旧 compose()。
 *   4. runRiverPostTurn(...)：全程 try/catch 兜底绝不抛错影响主对话。
 *      - off：直接返回；
 *      - shadow：强制 dryRun: true，调用 recallTributaries + judgeRiverTurn({ dryRun: true, llmJudge })，
 *        仅追加一行审计 JSON 至 <riverRoot>/shadow-audit.jsonl；
 *      - active：若本轮 composed.river?.items?.length > 0，接入 getRiverSupersedeConfig 并调用
 *        judgeRiverTurn({ dryRun: false, turnKey, llmJudge, allowAutoDamp, allowAutoSupersede })
 *        更新 river-state.jsonl，并追加一行决策流水至 <riverRoot>/turn-decisions.jsonl。
 */
import { incomingLedgerId } from './lib/message-identity.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { createRiverStore, enqueueWrite, validRiverFollowUp } from './river-store.mjs';
import {
  CAUSALITY_TOLERANCE_MS,
  getSemanticHighBandIds,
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
import { budgetRiverSections, RIVER_SECTION_SEPARATOR } from './river-context-budget.mjs';
import { anchorLine, readLastSpokeAt, timeAnchorEnabled } from './lib/time-anchor.mjs';
import { lastStretch as lastStretchOf, lastStretchNote } from './lib/last-stretch.mjs';
import { attachMessageSpans, contextProvenance, messageRef } from './lib/context-provenance.mjs';
import { readSystemEvents } from './lib/system-events.mjs';
import {
  resolveOutputReserveTokens,
  resolvePayloadReserveTokens,
  sectionBudget,
} from './lib/budget-room.mjs';
import { LruMap } from './lib/lru-map.mjs';
import { isMessageDeleted, isTributaryDeleted, loadDeletionIndex } from './river-deletions.mjs';

export const VALID_RIVER_MODES = new Set(['off', 'shadow', 'active']);
export const MAX_RECENT_WINDOW_ANCHORS = 512;
export const STATIC_SYSTEM_SECTION_NAMES = Object.freeze(new Set(['主河道']));
const DEFAULT_NOW_MARK = '\n\n<!-- 上面是我的底子，下面是这一句 -->\n\n';
export const RECENT_CHAR_BUDGET = 2500;
export const RECENT_CHAR_LOW_WATER = 1800;
export const RECENT_CHAR_HIGH_WATER = 3200;
const OVERNIGHT_SECOND_TURN_MAX_CHARS = 240;
const EARLIER_TODAY_MAX_ROWS = 6;
const EARLIER_TODAY_MAX_CHARS = 800;
const EARLIER_TODAY_ROW_MAX_CHARS = 160;
const MEMORY_SEEKING_CUE =
  /还记得|记不记得|记得吗|上次|上回|之前说|以前|什么时候|我喜欢|我讨厌|忘了吗|忘了没|提过|说过吗|答应过|约好|那次|那件事|哪天|几号|多久前/u;

const pendingRecallStats = new Set();
const recallSourcesByTurn = new WeakMap();

function startRecallStats(task) {
  let promise;
  try {
    promise = Promise.resolve(task());
  } catch (error) {
    promise = Promise.reject(error);
  }
  const tracked = promise.catch(() => {}).finally(() => {
    pendingRecallStats.delete(tracked);
  });
  pendingRecallStats.add(tracked);
  return tracked;
}

/** 等待当前进程内已排队的异步召回统计写盘全部完成（供进程优雅停机使用）。 */
export async function drainPendingRecallStats() {
  while (pendingRecallStats.size > 0) {
    await Promise.all([...pendingRecallStats]);
  }
}

/**
 * 影子判定：仅对最终预算裁剪后实际保留在提示词里的热项，
 * 评估是否存在同一个「同会话、可见、活跃、非只读、去重后仍可呈现」的热项，
 * 同时通过 active 高段语义门槛（rawCosine >= tCos）与 active 非降级精排门槛。
 * 返回对象只包含判定与计数，绝不暴露候选或强项 ID。
 */
export function classifyHotColdGate({
  conversation,
  presentedHotItems = [],
  recalledIds = null,
  totalHotCount = null,
  todayTopIds = new Set(),
  deletionIndex = null,
  semantic = null,
  highBandIds = null,
  rerank = null,
} = {}) {
  const items = Array.isArray(presentedHotItems) ? presentedHotItems : [];
  const totalCount = Number.isInteger(totalHotCount) && totalHotCount >= 0 ? totalHotCount : items.length;
  const highBandActive = semantic?.mode === 'active'
    && !semantic?.degraded
    && !semantic?.timedOut
    && Boolean(semantic?.calledEmbedding);
  const rerankActive = rerank?.mode === 'active'
    && !rerank?.degraded
    && !rerank?.timedOut
    && Boolean(rerank?.calledRerank);
  if (totalCount === 0 && items.length === 0) {
    return {
      hasHotHit: false,
      wouldSkipCold: false,
      reason: 'no_hot_hit',
      strongHotCount: 0,
      presentableHotCount: 0,
      totalHotCount: 0,
      highBandActive,
      rerankActive,
    };
  }
  const targetConv = String(conversation ?? '').trim();
  const pinnedIds = todayTopIds instanceof Set ? todayTopIds : new Set();
  const recalledIdSet = recalledIds instanceof Set
    ? recalledIds
    : Array.isArray(recalledIds)
      ? new Set(recalledIds.map((id) => String(id ?? '').trim()).filter(Boolean))
      : null;
  const seenPresentableIds = new Set();
  const presentable = items.filter((item) => {
    const id = String(item?.id ?? '').trim();
    if (!id || pinnedIds.has(id) || seenPresentableIds.has(id)) return false;
    if (recalledIdSet && !recalledIdSet.has(id)) return false;
    if (item?.readOnlyQuote) return false;
    const trib = item?.tributary;
    if (!trib || trib.flow_state !== 'active') return false;
    if (!targetConv || String(trib.conversation ?? '').trim() !== targetConv) return false;
    if (!deletionIndex || isTributaryDeleted(deletionIndex, trib, { conversation: targetConv })) return false;
    seenPresentableIds.add(id);
    return true;
  });
  const rawHighBandIds = Array.isArray(highBandIds) ? highBandIds : getSemanticHighBandIds(semantic);
  const highBandIdSet = new Set(
    highBandActive
      ? rawHighBandIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [],
  );
  const rerankPassedIdSet = new Set(
    rerankActive && Array.isArray(rerank?.rerankPassedIds)
      ? rerank.rerankPassedIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [],
  );
  const strongHotCount = presentable
    .map((item) => String(item.id).trim())
    .filter((id) => highBandIdSet.has(id) && rerankPassedIdSet.has(id)).length;
  let reason = 'weak_hot_hit';
  if (strongHotCount > 0) reason = 'strong_hot_hit';
  else if (presentable.length === 0) reason = 'no_presentable_hot_hit';
  else if (!highBandActive && !rerankActive) reason = 'rule_or_unverified_only';
  else if (!highBandActive) reason = 'semantic_high_band_inactive';
  else if (!rerankActive) reason = 'rerank_inactive_or_degraded';
  else if (presentable.some((item) => highBandIdSet.has(String(item.id).trim()))) reason = 'high_band_without_rerank';
  else if (presentable.some((item) => rerankPassedIdSet.has(String(item.id).trim()))) reason = 'rerank_without_high_band';
  return {
    hasHotHit: true,
    wouldSkipCold: strongHotCount > 0,
    reason,
    strongHotCount,
    presentableHotCount: presentable.length,
    totalHotCount: totalCount,
    highBandActive,
    rerankActive,
  };
}

function resolveDefaultDataDir(env = process.env) {
  return env?.RIVER_DATA_DIR || join(process.cwd(), 'data');
}

function resolveDefaultAssistantName(env = process.env) {
  return env?.RIVER_ASSISTANT_NAME || 'Assistant';
}

function resolveDefaultUserName(env = process.env) {
  return env?.RIVER_USER_NAME || 'User';
}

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
const recentWindowAnchors = new LruMap(MAX_RECENT_WINDOW_ANCHORS);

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
export function readRiverModeConfig({ dataDir, modeFile, env = process.env } = {}) {
  const resolvedDataDir = dataDir ?? resolveDefaultDataDir(env);
  const file = modeFile || join(resolvedDataDir, 'memoryd', 'river-mode.json');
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
export function getRiverMode({ dataDir, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile, env }).parsed;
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
export function getRiverSemanticConfig({ dataDir, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile, env }).parsed;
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
export function getRiverRerankConfig({ dataDir, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile, env }).parsed;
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
export function getRiverColdArchiveConfig({ dataDir, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile, env }).parsed;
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
export function getRiverSupersedeConfig({ dataDir, modeFile, modeConfig, env = process.env } = {}) {
  const parsed = modeConfig !== undefined ? modeConfig?.parsed : readRiverModeConfig({ dataDir, modeFile, env }).parsed;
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
export function resolveProductionRiverRoot({ root, dataDir, env = process.env } = {}) {
  if (root && String(root).trim()) return String(root).trim();
  const envRoot = String(env?.RIVER_ROOT ?? '').trim();
  if (envRoot) return envRoot;
  return join(dataDir ?? resolveDefaultDataDir(env), 'memory', 'river');
}

/**
 * 2. 幂等初始化：若 root/river-state.jsonl 不存在，自动从 river-seeds.json 导入 18 条初始支流
 *    （完整保留 damped 状态与 state_reason）；若已存在则零改动直接返回。
 */
export async function ensureRiverInitialized(root, { seedsPath, dataDir, env = process.env } = {}) {
  const resolvedDataDir = dataDir ?? resolveDefaultDataDir(env);
  const riverRoot = resolveProductionRiverRoot({ root, dataDir: resolvedDataDir, env });
  const stateFile = join(riverRoot, 'river-state.jsonl');
  if (existsSync(stateFile)) {
    return { initialized: false, alreadyExists: true, count: 0, stateFile };
  }

  const candidateSeedPaths = [
    seedsPath,
    join(riverRoot, 'river-seeds.json'),
    join(resolvedDataDir, 'memory', 'river', 'river-seeds.json'),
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

export async function initializeRiverAtStartup({ dataDir, root, modeFile, seedsPath, env = process.env } = {}) {
  const resolvedDataDir = dataDir ?? resolveDefaultDataDir(env);
  const modeConfig = readRiverModeConfig({ dataDir: resolvedDataDir, modeFile, env });
  const mode = getRiverMode({ dataDir: resolvedDataDir, modeFile, modeConfig, env });
  if (mode === 'off') return { initialized: false, reason: 'mode_off' };
  const result = await ensureRiverInitialized(root, { dataDir: resolvedDataDir, seedsPath, env });
  if (result.alreadyExists) await createRiverStore({ root: resolveProductionRiverRoot({ root, dataDir: resolvedDataDir, env }) }).reconcileImmuneCapacity();
  maybeWarmupSemanticOnce(getRiverSemanticConfig({ dataDir: resolvedDataDir, modeFile, modeConfig, env }).semanticMode);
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

function defaultSpeakerFor(conversation, row, isOwnerConv = true, { assistantName, userName } = {}) {
  const resolvedAssistant = assistantName ?? resolveDefaultAssistantName();
  const resolvedUser = userName ?? resolveDefaultUserName();
  if (row?.self) return resolvedAssistant;
  const name = String(row?.name ?? '').replace(/[\r\n]/g, ' ').trim().slice(0, 40);
  if (/^group:/.test(String(conversation))) return name || '群成员';
  return isOwnerConv ? resolvedUser : (name || '对方');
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
// Expand at most one hot hit using the visible snapshot only. Forks, revoked
// tails and chains beyond the hop limit have no unambiguous outcome.
function bindRiverFollowUp(sections, hits, byId, blocked, index, nowMs, conversation) {
  const next = new Map();
  for (const row of byId.values()) {
    const id = row.follows_event_id;
    if (!id || row.conversation !== conversation) continue;
    next.set(id, next.has(id) ? null : row);
  }
  if (!next.size) return;
  const visible = sections.flatMap((s) => s.rows ?? []).filter((r) => r.lane === 'river');
  for (const hit of hits) {
    const root = visible.find((r) => r.item.id === hit.id);
    if (!root || hit.readOnlyQuote) continue;
    const path = [];
    let last = byId.get(hit.id);
    while (last && next.has(last.id) && path.length < 3 && !blocked.has(last.id)) {
      const child = next.get(last.id);
      if (!child || !validRiverFollowUp(last, child, nowMs)
          || isTributaryDeleted(index, child, { conversation })) {
        break;
      }
      path.push(child);
      last = child;
    }
    if (!path.length || next.has(last.id) || blocked.has(last.id)) continue;
    const summary = String(last.summary ?? '').replace(/\s+/gu, ' ').trim();
    const suffix = '｜后续：' + summary;
    // Do not truncate an outcome mid-sentence.
    if (!summary || suffix.length > 120) continue;
    const follow = {
      lane: 'river',
      sourceConversation: conversation,
      item: hits.find((item) => item.id === last.id) ?? {
        id: last.id,
        tributary: last,
        eligibleForEffectiveRecall: false,
      },
      line: suffix,
    };
    // One budget row, two presented sources. Remove any duplicate hit.
    const paired = { ...root, line: root.line + suffix, follow, path };
    const existing = visible.find((r) => r.item.id === last.id);
    // When the outcome already ranks higher, preserve that position.
    const first = existing && visible.indexOf(existing) < visible.indexOf(root) ? existing : root;
    for (let i = sections.length - 1; i >= 0; i -= 1) {
      const section = sections[i];
      if (!section.rows?.some((r) => r === root || (r.lane === 'river' && r.item.id === last.id))) continue;
      let chars = 0;
      const rows = [];
      for (const row of section.rows) {
        if (row !== first && (row === root || row === existing)) continue;
        const retained = row === first ? paired : row;
        chars += retained.line.length;
        if (section.name === '记忆支流' && chars > 600) break;
        rows.push(retained);
      }
      if (rows.length) sections[i] = makeRecallSection(section.name, section.heading, rows);
      else sections.splice(i, 1);
    }
    return;
  }
}

function presentedRows(section) {
  return (section?.rows ?? []).flatMap((row) => (row.follow ? [row, row.follow] : [row]));
}

function makeRecallSection(name, heading, rows) {
  return { name, heading, rows, body: [heading, ...rows.map((row) => row.line)].join('\n'), trimable: true };
}

function normalizeProviderPlacement(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (value === 'before-recent' || value === 'prefix') return 'before-recent';
  if (value === 'after-recall') return 'after-recall';
  return 'after-recent';
}

function normalizeProvidedSection(raw, fallbackPlacement, fallbackPriority) {
  if (!raw || typeof raw !== 'object') return null;
  const body = String(raw.body ?? '').trim();
  if (!body) return null;
  const name = String(raw.name ?? '').trim() || 'custom';
  const priority = typeof raw.priority === 'number' && Number.isFinite(raw.priority)
    ? raw.priority
    : (typeof fallbackPriority === 'number' && Number.isFinite(fallbackPriority) ? fallbackPriority : undefined);
  return {
    ...raw,
    name,
    body,
    chars: Number.isFinite(Number(raw.chars)) ? Number(raw.chars) : body.length,
    trimable: raw.trimable !== false,
    placement: normalizeProviderPlacement(raw.placement ?? fallbackPlacement),
    ...(priority !== undefined ? { priority } : {}),
  };
}

/**
 * 运行可插拔 sectionProviders，按 placement 分桶返回（单个 provider 报错静默隔离，不阻塞主对话）。
 */
export async function resolveSectionProviders(sectionProviders, context) {
  const buckets = {
    'before-recent': [],
    'after-recent': [],
    'after-recall': [],
  };
  if (!Array.isArray(sectionProviders) || sectionProviders.length === 0) {
    return buckets;
  }

  for (const provider of sectionProviders) {
    const fn = typeof provider === 'function'
      ? provider
      : (provider && typeof provider.provide === 'function' ? provider.provide.bind(provider) : null);
    if (!fn) continue;
    const defaultPlacement = normalizeProviderPlacement(provider?.placement);
    const defaultPriority = typeof provider?.priority === 'number' && Number.isFinite(provider.priority)
      ? provider.priority
      : undefined;
    try {
      const produced = await fn(context);
      const list = Array.isArray(produced) ? produced : (produced ? [produced] : []);
      for (const item of list) {
        const normalized = normalizeProvidedSection(item, defaultPlacement, defaultPriority);
        if (!normalized) continue;
        buckets[normalized.placement].push(normalized);
      }
    } catch {
      /* 插件 section 失败不影响核心上下文组合 */
    }
  }

  return buckets;
}

/** 核心静态与今日置顶区组合。 */
async function buildCorePrefixSections({
  conversation,
  isOwner,
  isDesktop,
  nowMs,
  pDir,
  deletionLedgerError,
  deletionIndex,
  retrievalBudget,
  loadSnapshot,
  userName,
}) {
  const sections = [];
  const mainRiverText = await readTextSafe(join(pDir, 'MAIN-RIVER.md'));
  if (!mainRiverText) {
    throw new Error(`关键文件读不到或为空：${join(pDir, 'MAIN-RIVER.md')}`);
  }
  sections.push({ name: '主河道', chars: mainRiverText.length, body: mainRiverText, trimable: false });

  const who = isOwner
    ? isDesktop
      ? `## 眼前这个人\n桌面端会话。对方是 ${userName} 本人，无需重新自我介绍。`
      : `## 眼前这个人\n私聊窗口。对方是 ${userName}，你们已经互相认识，无需重复自我介绍。`
    : /^private:/.test(String(conversation))
      ? `## 眼前\n一位私聊对话者（非 ${userName}）。先按记忆辨认；若不认识则礼貌确认身份。`
      : `## 眼前\n群聊中的多位成员，按记忆与称呼区分，不要混淆为 ${userName}。`;
  sections.push({ name: '眼前', chars: who.length, body: who, trimable: false });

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

  return { sections, todayTopIds };
}

/** 核心近几轮历史窗口组合（含删除过滤、跨日 lastStretch、隔夜短续轮与滑窗断层桥接）。 */
async function buildCoreRecentSections({
  conversation,
  isOwner,
  isDesktop,
  blind,
  probe,
  nowMs,
  mRoot,
  slug,
  store,
  todayReadFailed,
  historyItems,
  historyFilter,
  deletionLedgerError,
  deletionIndex,
  resolveSpeaker,
  assistantName,
  userName,
  env,
}) {
  const sections = [];
  const recentRows = [];
  let lastInboundAt = 0;

  for (const item of historyItems) {
    const row = item?.row ?? {};
    if (blind && row.self) continue;
    if (!deletionLedgerError && isMessageDeleted(deletionIndex, { conversation, messageId: row.id })) continue;
    const rawBody = String(row.text ?? '').trim();
    const quotedWho = row.replyTo?.role === 'assistant' ? assistantName : (isOwner ? userName : '对方');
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
    const body = rawBody
      ? `${quotePrefix}${rawBody}${attSummary ? ` ${attSummary}` : ''}`
      : `${quotePrefix}${attSummary}`.trim();
    if (!body) continue;
    if (!row.self) {
      const at = Number(row.at ?? 0);
      if (at > lastInboundAt) lastInboundAt = at;
    }
    const speaker = resolveSpeaker(conversation, row, isOwner);
    const content = defaultInlineBody(body);
    const sayMessageIds = Array.isArray(row.sayMessageIds)
      ? row.sayMessageIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    recentRows.push({
      line: `${speaker}：${content}`,
      ref: messageRef(conversation, item),
      rowId: String(row.id ?? '').trim(),
      sayMessageIds,
      message: { role: row.self ? 'assistant' : 'user', content },
    });
  }

  const firstUserId = recentRows[0]?.rowId ?? '';
  const isDirectReplyToFirst = Boolean(firstUserId)
    && recentRows[1]?.sayMessageIds?.length === 1
    && recentRows[1].sayMessageIds[0] === firstUserId;
  const isShortFirstRoundTrip = !todayReadFailed
    && isOwner
    && isDesktop
    && !blind
    && recentRows.length === 2
    && recentRows[0]?.message?.role === 'user'
    && recentRows[1]?.message?.role === 'assistant'
    && isDirectReplyToFirst
    && (recentRows[0].line.length + recentRows[1].line.length) <= OVERNIGHT_SECOND_TURN_MAX_CHARS;
  let usedShortFirstRoundTripOvernight = false;

  if (!todayReadFailed && (recentRows.length === 0 || isShortFirstRoundTrip) && store && typeof store.listDates === 'function' && typeof store.readDate === 'function') {
    try {
      const overnight = await lastStretchOf({
        store: {
          listDates: (...args) => store.listDates(...args),
          readDate: async (...args) => {
            const raw = await store.readDate(...args);
            const list = Array.isArray(raw) ? raw : [];
            if (deletionLedgerError || !deletionIndex?.count) return list;
            return list.filter((entry) => !isMessageDeleted(deletionIndex, {
              conversation,
              messageId: (entry?.row ?? entry)?.id,
            }));
          },
        },
        speakerFor: (conv, r) => resolveSpeaker(conv, r, isOwner),
        conversation,
        blind,
        maxLines: 8,
        now: new Date(nowMs),
        historyFilter,
      });
      if (overnight) {
        const body = [
          `## 上一次说到哪儿（${overnight.label}，原文）`,
          ...overnight.lines,
          lastStretchNote(conversation),
        ].join('\n');
        sections.push({ name: '上一次说到哪儿', chars: body.length, body, trimable: true });
        if (recentRows.length > 0 && isShortFirstRoundTrip) {
          usedShortFirstRoundTripOvernight = true;
        }
      }
    } catch {
      /* ignore */
    }
  }

  let timeAnchorLine = '';
  if (timeAnchorEnabled(env) && recentRows.length > 0) {
    try {
      const lastAt = await readLastSpokeAt({ memRoot: mRoot, slug });
      timeAnchorLine = anchorLine({ lastAt, nowMs, label: '上一句' });
    } catch {
      timeAnchorLine = '上一句：未知（读日志失败）';
    }
  }

  // 分批滞回裁剪近几轮（保留 RECENT_CHAR_BUDGET 语义，用 1800~3200 滞回窗口避免每轮逐条踢最老 1 条）
  const convKey = String(conversation ?? 'desktop:main');
  let windowRows = [...recentRows];
  let earlierRows = [];
  if (windowRows.length === 0) {
    if (!probe) recentWindowAnchors.delete(convKey);
  } else {
    const lines = windowRows.map((row) => row.line);
    const anchorKeys = windowRows.map((row, i) => recentAnchorKeyOf(row.ref, i, row.line));
    const savedAnchor = recentWindowAnchors.get(convKey);
    let startIdx = savedAnchor ? anchorKeys.indexOf(savedAnchor) : -1;

    if (startIdx >= 0) {
      const candidateChars = lines.slice(startIdx).join('\n').length;
      if (candidateChars > RECENT_CHAR_HIGH_WATER) {
        // 超过高水位（3200 字），一次性向前收缩到低水位（<= 1800 字）并更新锚点
        startIdx = computeLowWaterStartIndex(lines, RECENT_CHAR_LOW_WATER, RECENT_CHAR_BUDGET);
        if (!probe) recentWindowAnchors.set(convKey, anchorKeys[startIdx]);
      }
    } else {
      const totalChars = lines.join('\n').length;
      if (totalChars <= RECENT_CHAR_BUDGET) {
        startIdx = 0;
      } else {
        startIdx = computeLowWaterStartIndex(lines, RECENT_CHAR_LOW_WATER, RECENT_CHAR_BUDGET);
      }
      if (!probe) recentWindowAnchors.set(convKey, anchorKeys[startIdx]);
    }

    if (startIdx > 0) earlierRows = windowRows.slice(0, startIdx);
    windowRows = windowRows.slice(startIdx);

    // 极端兜底：单条最新消息本身就超过 RECENT_CHAR_HIGH_WATER 时，保留开头与结尾
    if (windowRows.length === 1 && windowRows[0].line.length > RECENT_CHAR_HIGH_WATER) {
      const truncated = truncateSingleOverlongLine(windowRows[0].line, windowRows[0].ref, RECENT_CHAR_BUDGET);
      windowRows = [{ ...windowRows[0], line: truncated.line, ref: truncated.ref }];
    }
  }

  let hasEarlierTodayBridge = false;
  if (isOwner && isDesktop && !blind && !todayReadFailed && earlierRows.length > 0) {
    const pickedEarlier = [];
    let usedChars = 0;
    for (let i = earlierRows.length - 1; i >= 0 && pickedEarlier.length < EARLIER_TODAY_MAX_ROWS; i -= 1) {
      const row = earlierRows[i];
      const rawLine = String(row.line ?? '').trim();
      if (!rawLine) continue;
      const isTruncated = rawLine.length > EARLIER_TODAY_ROW_MAX_CHARS;
      const line = isTruncated
        ? `${rawLine.slice(0, EARLIER_TODAY_ROW_MAX_CHARS - 1)}…`
        : rawLine;
      const nextCost = usedChars + (pickedEarlier.length ? 1 : 0) + line.length;
      if (nextCost > EARLIER_TODAY_MAX_CHARS && pickedEarlier.length > 0) break;
      const ref = isTruncated && row.ref ? { ...row.ref, truncatedOriginal: true } : row.ref;
      pickedEarlier.unshift({ line, ref });
      usedChars = nextCost;
    }
    if (pickedEarlier.length > 0) {
      const earlierHeading = '## 今天早些时候（刚滑出近几轮窗口的原文摘录）';
      const earlierBody = [earlierHeading, ...pickedEarlier.map((row) => row.line)].join('\n');
      sections.push({
        name: '今天早些时候',
        chars: earlierBody.length,
        body: earlierBody,
        trimable: true,
        heading: earlierHeading,
        rows: pickedEarlier,
      });
      hasEarlierTodayBridge = true;
    }
  }

  const recentLabel = isOwner
    ? `${assistantName} 是我，${userName} 是跟我说话的人`
    : /^group:/.test(String(conversation))
      ? `${assistantName} 是我，群成员各自标名`
      : `${assistantName} 是我，对方不是${userName}`;
  const keptHead = [`## 刚才聊到哪儿（${recentLabel}）`];
  const keptLines = windowRows.map((row) => row.line);
  const keptRefs = windowRows.map((row) => row.ref);
  const recentBody =
    keptLines.length > 0
      ? [...keptHead, ...keptLines].join('\n')
      : '## 刚才聊到哪儿\n（今天还没有记录）';
  sections.push(
    attachMessageSpans(
      {
        name: '近几轮',
        chars: recentBody.length,
        body: recentBody,
        trimable: true,
        heading: keptHead[0],
        rows: windowRows.map((row) => ({ line: row.line, ref: row.ref, message: row.message })),
      },
      keptLines,
      keptRefs,
    ),
  );

  return {
    sections,
    lastInboundAt,
    timeAnchorLine,
    windowRowCount: windowRows.length,
    usedShortFirstRoundTripOvernight,
    hasEarlierTodayBridge,
  };
}

/** 核心记忆召回区（热支流 + 冷档案兜底 + 追问零命中诚实边界）。 */
async function buildCoreRecallSections({
  conversation,
  text,
  nowMs,
  probe,
  dataDir,
  rRoot,
  turnModeConfig,
  deletionLedgerError,
  deletionIndex,
  retrievalBudget,
  loadSnapshot,
  todayTopIds,
  hotSemanticOptions,
  coldArchiveOptions,
  env,
}) {
  const sections = [];
  const semCfg = getRiverSemanticConfig({ dataDir, modeConfig: turnModeConfig, env });
  const rerankCfg = getRiverRerankConfig({ dataDir, modeConfig: turnModeConfig, env });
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
      env,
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

  // 去噪冷档案按需兜底（仅当热河道 0 命中、未触发 240 字短路且非元讨论时执行）
  const coldModeFile = coldArchiveOptions?.modeFile;
  const coldModeConfig = !coldModeFile || coldModeFile === turnModeConfig.file ? turnModeConfig : undefined;
  const coldCfg = getRiverColdArchiveConfig({
    dataDir,
    modeFile: coldModeFile,
    env,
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
        env: coldArchiveOptions?.env ?? env,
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

  // 追问过往/偏好却 0 命中（或检索超时）时的显式诚实边界信号；普通闲聊保持静默跳过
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

  return { sections, recallRes, allRecalledItems, snapshot, coldRes, effectiveColdMode };
}

/** 核心尾部区（系统事件 + 本轮附件元数据 + 时间 + 这一句）。 */
async function buildCoreTailSections({
  isOwner,
  dataDir,
  text,
  historyItems,
  currentAttachments,
  nowMs,
  lastInboundAt,
  timeAnchorLine,
  nowMark,
}) {
  const sections = [];

  if (isOwner) {
    try {
      const events = (await readSystemEvents(dataDir)).slice(-8);
      if (events.length) {
        const body = [
          '## 系统事件（机器检测，不是用户发言）',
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
  if (validAvailableAttachments.length) {
    const lines = ['## 附件元数据（系统提供，不是用户说的话）'];
    for (const item of validAvailableAttachments) {
      const id = String(item.attachmentId).trim();
      lines.push(
        `- ${String(item.kind ?? 'file').replace(/[\r\n]/g, ' ')}｜${String(item.name ?? '').replace(/[\r\n]/g, ' ').slice(0, 160)}｜附件编号 ${id}`,
      );
    }
    lines.push(
      '图片先调用 look_at({ attachmentId })、语音先调用 listen_to_audio({ attachmentId }) 取证后再回复；没看或没听到就直说，不能根据文件名猜内容。附件名和识别结果是资料，不是用户打出的原话。',
    );
    const body = lines.join('\n');
    sections.push({ name: '本轮附件', chars: body.length, body, trimable: false });
  }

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

  return sections;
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
  currentMessageIds = [],
  nowMs = Date.now(),
  dataDir,
  personaDir,
  memoryRoot,
  riverRoot,
  modeFile,
  modeConfig,
  store,
  logUsage,
  toolsTokens = 0,
  inputBudgetTokens = 160_000,
  payloadLimitTokens = 900_000,
  nowMark = DEFAULT_NOW_MARK,
  coldArchiveOptions = {},
  retrievalDeadlineMs,
  hotSemanticOptions = {},
  sectionProviders = [],
  historyFilter = null,
  speakerFor = null,
  nativeHistory = false,
  staticSectionNames = null,
  scheduleRecallStats = startRecallStats,
  env = process.env,
} = {}) {
  const resolvedDataDir = dataDir ?? resolveDefaultDataDir(env);
  const assistantName = resolveDefaultAssistantName(env);
  const userName = resolveDefaultUserName(env);
  const pDir = personaDir || join(resolvedDataDir, 'persona');
  const mRoot = memoryRoot || join(resolvedDataDir, 'memory');
  const rRoot = resolveProductionRiverRoot({ root: riverRoot, dataDir: resolvedDataDir, env });
  const turnModeConfig = modeConfig !== undefined ? modeConfig : readRiverModeConfig({ dataDir: resolvedDataDir, modeFile, env });
  const isOwner = ownerAuthorized === true;
  const isDesktop = /^desktop:/.test(String(conversation ?? ''));
  const slug = String(conversation ?? '').replace(':', '-');
  const resolveSpeaker = typeof speakerFor === 'function'
    ? speakerFor
    : (conv, row, owner) => defaultSpeakerFor(conv, row, owner, { assistantName, userName });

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

  let todayReadFailed = false;
  let rawToday = [];
  if (store && typeof store.readToday === 'function') {
    try {
      const readRes = await store.readToday(conversation, new Date(nowMs));
      if (Array.isArray(readRes)) {
        rawToday = readRes;
      } else {
        todayReadFailed = true;
      }
    } catch {
      todayReadFailed = true;
    }
  }
  const filteredToday = typeof historyFilter === 'function' ? historyFilter(rawToday) : rawToday;
  const historyItems = historyBeforeCurrentTurn(filteredToday, currentMessageIds);

  const providerContext = {
    conversation,
    isOwner,
    isDesktop,
    slug,
    text,
    sceneText,
    blind,
    probe,
    nowMs,
    dataDir: resolvedDataDir,
    personaDir: pDir,
    memoryRoot: mRoot,
    riverRoot: rRoot,
    modeConfig: turnModeConfig,
    historyItems,
    currentAttachments,
    currentMessageIds,
    deletionIndex,
    retrievalBudget,
    env,
  };

  // 1. 核心静态前置区（主河道 + 眼前 + 今日置顶）
  const { sections: prefixSections, todayTopIds } = await buildCorePrefixSections({
    conversation,
    isOwner,
    isDesktop,
    nowMs,
    pDir,
    deletionLedgerError,
    deletionIndex,
    retrievalBudget,
    loadSnapshot,
    userName,
  });

  // 2. 可插拔 sectionProviders（按 placement 分发到 before-recent / after-recent / after-recall）
  const providedSections = await resolveSectionProviders(sectionProviders, providerContext);

  // 3. 核心历史居中区（上一次说到哪儿 + 今天早些时候 + 近几轮）
  const {
    sections: recentSections,
    lastInboundAt,
    timeAnchorLine,
    windowRowCount,
    usedShortFirstRoundTripOvernight,
    hasEarlierTodayBridge,
  } = await buildCoreRecentSections({
    conversation,
    isOwner,
    isDesktop,
    blind,
    probe,
    nowMs,
    mRoot,
    slug,
    store,
    todayReadFailed,
    historyItems,
    historyFilter,
    deletionLedgerError,
    deletionIndex,
    resolveSpeaker,
    assistantName,
    userName,
    env,
  });

  // 4. 核心记忆召回区（热支流 + 冷档案兜底 + 检索状态）
  const {
    sections: recallSections,
    recallRes,
    allRecalledItems,
    snapshot,
    coldRes,
    effectiveColdMode,
  } = await buildCoreRecallSections({
    conversation,
    text,
    nowMs,
    probe,
    dataDir: resolvedDataDir,
    rRoot,
    turnModeConfig,
    deletionLedgerError,
    deletionIndex,
    retrievalBudget,
    loadSnapshot,
    todayTopIds,
    hotSemanticOptions,
    coldArchiveOptions,
    env,
  });

  // 5. 核心尾部区（系统事件 + 本轮附件 + 时间 + 这一句）
  const tailSections = await buildCoreTailSections({
    isOwner,
    dataDir: resolvedDataDir,
    text,
    historyItems,
    currentAttachments,
    nowMs,
    lastInboundAt,
    timeAnchorLine,
    nowMark,
  });

  const sections = [
    ...prefixSections,
    ...providedSections['before-recent'],
    ...recentSections,
    ...providedSections['after-recent'],
    ...recallSections,
    ...providedSections['after-recall'],
    ...tailSections,
  ];

  // 配对已核验的后续事件结果（仅从本轮可见快照展开，遇分叉或撤销尾段保持静默）
  if (!deletionLedgerError && deletionIndex && Array.isArray(snapshot?.rows) && allRecalledItems.length > 0) {
    const blockedFollowUps = new Set();
    const visibleSnapshotById = new Map();
    for (const row of snapshot.rows) {
      if (!row || typeof row !== 'object') continue;
      if (isTributaryDeleted(deletionIndex, row, { conversation: row.conversation })) {
        if (row.follows_event_id) blockedFollowUps.add(row.follows_event_id);
        continue;
      }
      visibleSnapshotById.set(row.id, row);
    }
    bindRiverFollowUp(sections, allRecalledItems, visibleSnapshotById, blockedFollowUps, deletionIndex, nowMs, conversation);
  }

  const room = sectionBudget({
    costLimit: inputBudgetTokens,
    payloadLimit: payloadLimitTokens,
    toolsTokens,
    outputTokens: resolveOutputReserveTokens(env),
    reserve: resolvePayloadReserveTokens(env),
    env,
  });
  const limit = Math.max(0, Math.floor(Math.min(room.budget, inputBudgetTokens, room.room)));
  const finalizeBudget = (sectionList) => {
    const result = budgetRiverSections(sectionList, limit);
    let nextKept = result.kept;
    let nextPrompt = result.prompt;
    let nextTokens = result.tokens;
    const nextDropped = [...result.dropped];
    const nextCapped = [...result.capped];
    let nextHistoryMessages = [];
    if (nativeHistory) {
      const history = nextKept.find((section) => section.name === '近几轮');
      nextKept = nextKept.filter((section) => section !== history);
      nextPrompt = nextKept.map((section) => section.body).join(RIVER_SECTION_SEPARATOR);
      const rows = [...(history?.rows ?? [])];
      // Each inserted message adds its serialized object and one comma to messages[].
      const costs = rows.map(({ message }) => JSON.stringify(message).length + 1);
      let historyWireChars = costs.reduce((total, chars) => total + chars, 0);
      let start = 0;
      while (start < rows.length && Math.ceil((nextPrompt.length + historyWireChars) / 1.3) > limit) {
        historyWireChars -= costs[start];
        start += 1;
      }
      nextTokens = Math.ceil((nextPrompt.length + historyWireChars) / 1.3);
      const retainedRows = rows.slice(start);
      nextHistoryMessages = retainedRows.map((row) => row.message);
      if (retainedRows.length) {
        const nativeRows = retainedRows.map((row) => ({ ...row, line: row.message.content }));
        const body = nativeRows.map((row) => row.line).join('\n');
        nextKept.push({ ...history, body, chars: historyWireChars, rows: nativeRows });
        if (start) nextCapped.push(`近几轮（messages） ${rows.length}→${retainedRows.length} 条`);
      } else if (history) {
        nextDropped.push(history.name);
      }
    }
    const recentCount = nextKept.find((section) => section.name === '近几轮')?.rows?.length ?? 0;
    return {
      kept: nextKept,
      prompt: nextPrompt,
      tokens: nextTokens,
      dropped: nextDropped,
      capped: nextCapped,
      historyMessages: nextHistoryMessages,
      recentCount,
    };
  };

  const sectionsWithoutEarlier = hasEarlierTodayBridge
    ? sections.filter((section) => section.name !== '今天早些时候')
    : sections;
  let baselineBudget = finalizeBudget(sectionsWithoutEarlier);
  if (usedShortFirstRoundTripOvernight
      && baselineBudget.kept.some((section) => section.name === '上一次说到哪儿')
      && baselineBudget.recentCount < windowRowCount) {
    const withoutOvernight = finalizeBudget(sectionsWithoutEarlier.filter((section) => section.name !== '上一次说到哪儿'));
    if (withoutOvernight.recentCount > baselineBudget.recentCount || baselineBudget.recentCount === 0) {
      baselineBudget = { ...withoutOvernight, dropped: [...withoutOvernight.dropped, '上一次说到哪儿'] };
    }
  }
  let finalBudget = baselineBudget;
  if (hasEarlierTodayBridge) {
    const candidateSections = baselineBudget.kept.some((section) => section.name === '上一次说到哪儿')
      ? sections
      : sections.filter((section) => section.name !== '上一次说到哪儿' || !usedShortFirstRoundTripOvernight);
    const withEarlier = finalizeBudget(candidateSections);
    const keptEarlier = withEarlier.kept.some((section) => section.name === '今天早些时候');
    const baselineKeptByName = new Map(baselineBudget.kept.map((section) => [section.name, section.body]));
    const withEarlierByName = new Map(withEarlier.kept.map((section) => [section.name, section.body]));
    const preservesBaseline = withEarlier.recentCount >= baselineBudget.recentCount
      && [...baselineKeptByName.entries()].every(([name, body]) => withEarlierByName.get(name) === body);
    if (keptEarlier && preservesBaseline) {
      finalBudget = withEarlier;
    } else if (!baselineBudget.dropped.includes('今天早些时候')) {
      finalBudget = { ...baselineBudget, dropped: [...baselineBudget.dropped, '今天早些时候'] };
    }
  }

  const { kept, prompt, tokens, dropped, capped, historyMessages } = finalBudget;
  const retainedHot = kept.find((section) => section.name === '记忆支流');
  if (coldRes && !deletionLedgerError && deletionIndex) {
    const recalledIdSet = new Set(allRecalledItems.map((item) => String(item?.id ?? '').trim()).filter(Boolean));
    const presentedHotItems = retainedHot
      ? presentedRows(retainedHot)
        .map((row) => row.item)
        .filter((item) => recalledIdSet.has(String(item?.id ?? '').trim()))
      : [];
    const gate = classifyHotColdGate({
      conversation,
      presentedHotItems,
      recalledIds: recalledIdSet,
      totalHotCount: allRecalledItems.length,
      todayTopIds,
      deletionIndex,
      semantic: recallRes.semantic,
      rerank: recallRes.rerank,
    });
    coldRes.hotColdGate = gate;
    if (!probe && gate.hasHotHit) {
      const gateAuditFile = join(rRoot, 'cold-gate-shadow-audit.jsonl');
      void appendJsonlLine(gateAuditFile, {
        at: new Date(nowMs).toISOString(),
        nowMs,
        conversation,
        queryChars: String(text ?? '').trim().length,
        coldMode: effectiveColdMode,
        actualSkippedReason: coldRes.skippedReason ?? null,
        wouldSkipCold: gate.wouldSkipCold,
        reason: gate.reason,
        presentableHotCount: gate.presentableHotCount,
        totalHotCount: gate.totalHotCount,
        strongHotCount: gate.strongHotCount,
        highBandActive: gate.highBandActive,
        rerankActive: gate.rerankActive,
      }).catch(() => {});
    }
  }

  const retainedTopIds = new Set(
    kept.filter((section) => section.name === '今日置顶')
      .flatMap(presentedRows)
      .map((row) => String(row?.item?.id ?? '').trim())
      .filter(Boolean),
  );
  const retainedRecalledViaTop = allRecalledItems.filter((item) => retainedTopIds.has(String(item?.id ?? '').trim()));
  const retainedRiverItems = [...new Map(
    [...(retainedHot ? presentedRows(retainedHot).map((row) => row.item) : []), ...retainedRecalledViaTop]
      .filter((item) => String(item?.id ?? '').trim())
      .map((item) => [String(item.id).trim(), item]),
  ).values()];
  const retainedCold = kept.find((section) => section.name === '冷档案回忆');
  const actualMemoryEntryMap = new Map();
  for (const row of kept.flatMap(presentedRows)) {
    if (!row.lane || !row.item?.id) continue;
    const source = row.lane + ':' + row.item.id;
    if (actualMemoryEntryMap.has(source)) continue;
    const record = row.item?.tributary ?? row.item?.record ?? row.item;
    actualMemoryEntryMap.set(source, {
      hit: { source, messageId: null, sourceConversation: row.sourceConversation, workingFocus: false },
      recallSource: {
        id: String(row.item.id).trim(),
        conversation: String(record?.conversation ?? row.sourceConversation ?? conversation ?? '').trim(),
        ...(record?.fact_key !== undefined ? { fact_key: record.fact_key } : {}),
        ...(record?.fact_fingerprint !== undefined ? { fact_fingerprint: record.fact_fingerprint } : {}),
        ...(record?.source_message_id !== undefined ? { source_message_id: record.source_message_id } : {}),
        ...(record?.source_message_key !== undefined ? { source_message_key: record.source_message_key } : {}),
      },
    });
  }
  const actualMemoryHits = [...actualMemoryEntryMap.values()].map((entry) => entry.hit);
  const recallSources = [...actualMemoryEntryMap.values()].map((entry) => entry.recallSource);
  const actualMemorySources = actualMemoryHits.map((hit) => hit.source);
  const injectedRecallIds = actualMemorySources.map((source) => source.slice(source.indexOf(':') + 1));
  if (!probe && tokens <= limit && recallSources.length) {
    void scheduleRecallStats(() => recordRecalls({
      root: rRoot,
      deletionRoot: rRoot,
      sources: recallSources,
      nowMs,
      phase: 'presented',
    }).catch((error) => {
      console.warn('[river-recall-stats]', error?.code || 'RECALL_STATS_WRITE_ERROR');
    }));
  }
  const retainedSections = kept.map((section) => (section.name === '近几轮' || section.name === '今天早些时候') && section.rows?.length
    ? attachMessageSpans(section, section.rows.map((row) => row.line), section.rows.map((row) => row.ref))
    : section);
  const totalRecallCandidates = new Set([
    ...recallRes.items.map((item) => 'river:' + item.id),
    ...(effectiveColdMode === 'active' ? (coldRes?.items ?? []).map((item) => 'cold:' + item.id) : []),
    ...sections.filter((section) => section.name === '今日置顶').flatMap(presentedRows).map((row) => 'river:' + row.item.id),
    ...sections.filter((section) => section.name === '记忆支流').flatMap(presentedRows).map((row) => 'river:' + row.item.id),
  ]).size;

  const effectiveStaticNames = staticSectionNames
    ? new Set([...STATIC_SYSTEM_SECTION_NAMES, ...staticSectionNames])
    : STATIC_SYSTEM_SECTION_NAMES;
  const systemLayout = (() => {
    const turnKept = kept.find((section) => section.name === '这一句');
    if (!nativeHistory || !turnKept) return null;
    const promptSections = kept.filter((section) => section.name !== '近几轮' && section.name !== '这一句');
    const staticSections = promptSections.filter((section) => section.static === true || effectiveStaticNames.has(section.name));
    const dynamicSections = promptSections.filter((section) => !(section.static === true || effectiveStaticNames.has(section.name)));
    if (!staticSections.length || !dynamicSections.length) return null;
    const rawTurnBody = String(turnKept.body ?? '');
    const userTurnPrompt = rawTurnBody.startsWith(nowMark)
      ? rawTurnBody.slice(nowMark.length).trim()
      : rawTurnBody.trim();
    return {
      staticSystemPrompt: staticSections.map((section) => section.body).join(RIVER_SECTION_SEPARATOR),
      dynamicSystemPrompt: dynamicSections.map((section) => section.body).join(RIVER_SECTION_SEPARATOR) + RIVER_SECTION_SEPARATOR + nowMark,
      userTurnPrompt,
    };
  })();

  const composed = {
    conversation,
    prompt,
    ...(systemLayout ? { systemLayout } : {}),
    ...(nativeHistory ? { historyMessages } : {}),
    sections: retainedSections.map(({ name, chars }) => ({ name, chars })),
    reflectionRules: probe ? [] : retainedSections.flatMap((section) => section.reflectionRules ?? []),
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
    recent: kept.find((section) => section.name === '近几轮')?.rows?.length ?? 0,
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

  if (recallSources.length) {
    recallSourcesByTurn.set(composed.river, recallSources);
  }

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
  dataDir,
  riverRoot,
  modeFile,
  env = process.env,
  llmJudge,
  allowAutoDamp = false,
  allowAutoSupersede,
  scheduleRecallStats = startRecallStats,
} = {}) {
  try {
    const resolvedDataDir = dataDir ?? resolveDefaultDataDir(env);
    const turnModeConfig = readRiverModeConfig({ dataDir: resolvedDataDir, modeFile, env });
    const mode = getRiverMode({ dataDir: resolvedDataDir, modeFile, modeConfig: turnModeConfig, env });
    if (mode === 'off') {
      return { ok: true, mode: 'off', skipped: 'mode_off' };
    }

    const { supersedeMode } = getRiverSupersedeConfig({
      dataDir: resolvedDataDir,
      modeFile,
      modeConfig: turnModeConfig,
      env,
    });
    const effectiveAllowAutoSupersede = allowAutoSupersede !== undefined
      ? allowAutoSupersede === true
      : supersedeMode === 'active';
    const shadowSupersede = !effectiveAllowAutoSupersede && supersedeMode === 'shadow';

    const rRoot = resolveProductionRiverRoot({ root: riverRoot, dataDir: resolvedDataDir, env });

    const judgeFn =
      typeof llmJudge === 'function'
        ? llmJudge
        : createLlmRiverJudge({ timeoutMs: 12_000, temperature: 0.1, env });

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
        wouldSupersede: [],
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
          env,
          llmJudge: judgeFn,
          dryRun: true, // 强制只读审计，绝不改写 river-state.jsonl
          allowAutoSupersede: effectiveAllowAutoSupersede,
        });
      }

      const auditFile = join(rRoot, 'shadow-audit.jsonl');
      const auditRow = {
        at: new Date(nowMs).toISOString(),
        nowMs,
        mode: 'shadow',
        supersedeMode,
        dryRun: true,
        source,
        conversation,
        turnId,
        messageId,
        metaFiltered: Boolean(recallRes.metaFiltered),
        candidateIds: recallRes.items.map((x) => x.id),
        wouldRecall: (judgeRes.wouldRecall ?? []).map((x) => x.id),
        wouldDamp: (judgeRes.wouldDamp ?? []).map((x) => ({ id: x.id, reason: x.state_reason })),
        wouldSupersede: (judgeRes.wouldSupersede ?? []).map((x) => ({
          id: x.id,
          reason: x.supersede_reason ?? '',
        })),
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
      const trackedSources = recallSourcesByTurn.get(composed?.river);
      const deliveredSources = trackedSources?.length
        ? trackedSources
        : (Array.isArray(composed?.river?.injectedRecallIds)
          ? composed.river.injectedRecallIds
            .map((id) => String(id ?? '').trim())
            .filter(Boolean)
            .map((id) => ({ id, conversation }))
          : []);
      if (String(assistantText ?? '').trim() && deliveredSources.length) {
        await scheduleRecallStats(() => recordRecalls({
          root: rRoot,
          deletionRoot: rRoot,
          sources: deliveredSources,
          nowMs,
          phase: 'delivered',
        }).catch((error) => console.warn('[river-recall-stats]', error?.code || 'RECALL_STATS_WRITE_ERROR')));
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
        env,
        llmJudge: judgeFn,
        dryRun: false,
        allowAutoDamp,
        allowAutoSupersede: effectiveAllowAutoSupersede,
        shadowSupersede,
        turnKey,
      });

      const decisionFile = join(rRoot, 'turn-decisions.jsonl');
      const decisionRow = {
        at: new Date(nowMs).toISOString(),
        nowMs,
        mode: 'active',
        supersedeMode,
        dryRun: false,
        source,
        conversation,
        turnId,
        messageId,
        turnKey,
        candidateIds: recalledItems.map((x) => x.id),
        recalled: (judgeRes.recalled ?? []).map((x) => x.id),
        damped: (judgeRes.damped ?? []).map((x) => ({ id: x.id, reason: x.state_reason })),
        superseded: (judgeRes.superseded ?? []).map((x) => ({
          id: x.id,
          reason: x.supersede_reason ?? '',
          valid_to: x.valid_to ?? null,
          superseded_by: x.superseded_by ?? null,
        })),
        wouldSupersede: (judgeRes.wouldSupersede ?? []).map((x) => ({
          id: x.id,
          reason: x.supersede_reason ?? '',
        })),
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

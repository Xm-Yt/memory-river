/**
 * 记忆长河 V0.2 · 支流召回与湍流衰减排序（隔离沙盒 + 影子模式 · 安全加固与误报校准版）
 *
 * 核心设计与 V0.2 加固项：
 *   1. 会话隔离与状态闸门：按 conversation 严格过滤（缺省 fail-closed）；
 *      默认仅召回 flow_state === 'active' 的支流，damped / merged 一律拦截；
 *      仅当 allowDampedQuote = true 且查询明确索要原话时，damped 支流可作为只读原话参考返回，且不可记为有效唤醒。
 *   2. 时间因果闸门（Causality Gate）：
 *      若支流 occurred_at > nowMs + 60_000（在当前查询时刻尚未发生），直接拦截进 blocked（原因：未来时间戳(尚未发生)）。
 *   3. 元讨论 / 禁语清单 / 代码字符串防误召回闸门（isMetaOrLiteralQuery）：
 *      当 query 明显在讨论字面词本身、引用禁语清单、只复述规则或测试代码字符串且无真实回忆语境时，直接静默拦截。
 *   4. 无标签纯文本兜底收紧（防日常短句误撞）：
 *      - 过滤 STOP_BIGRAMS 日常高频二字词（自己、不是、开了、已经、可以、现在等）；
 *      - 英文/ASCII 按完整单词边界（长度 >= 3）匹配，禁止拆 2 字母切片（杜绝短词误匹配）；
 *      - 当 hitTags.length === 0 时，要求 textScore >= 0.38 且（命中 >= 2 个有效中文二字词 或 >= 1 个完整英文词）。
 *   5. 坏时间值稳定回退（computeTimeDecay）：
 *      若 last_recalled_at 为 null、0、负数、非法字符串或异常值导致 describeGap 失败，自动回退到有效的 occurred_at。
 *   6. 相对时间锚点渲染：renderRiverRecall 严格使用 occurredRelativeTime（真实发生时间），绝不用唤醒时间冒充。
 */
import { createRiverStore } from './river-store.mjs';
import { describeGap, toMs } from './lib/time-anchor.mjs';
import { isTributaryExpired } from './river-policy.mjs';
export { isTributaryExpired } from './river-policy.mjs';
import { isTributaryDeleted, loadDeletionIndex } from './river-deletions.mjs';
import {
  DEFAULT_MARGIN_MIN,
  DEFAULT_SEMANTIC_MODEL,
  DEFAULT_SEMANTIC_TIMEOUT_MS,
  DEFAULT_T_COS,
  DEFAULT_T_COS_MID,
  DEFAULT_T_FINAL,
  SEMANTIC_WEIGHT,
  scoreTributariesSemantically,
} from './river-semantic.mjs';
import {
  DEFAULT_RERANK_MIN_CANDIDATE_COS,
  DEFAULT_RERANK_PRE_COS,
  DEFAULT_RERANK_THRESHOLD,
  DEFAULT_RERANK_TIMEOUT_MS,
  DEFAULT_RERANK_TOP_K,
  rerankTributaries,
} from './river-rerank.mjs';

export const ASKS_QUOTE = /原话|原句|当时|怎么说的|说的是什么|一字不差|原原本本/;

export const META_DISCUSSION_CUE =
  /禁语清单|禁语表|违禁词|禁用词|这个词能不能说|能不能说这个词|只复述规则|复述规则|复述一遍规则|字面意思|作为关键词|测试字符串|检查渲染|正则表达式|代码字符串|字段名|变量名|标签列表|敏感词库/;
export const LITERAL_WORD_REF_CUE =
  /[“"「『'].+?[”"」』']\s*这(?:个|几个)?(?:词|字|标签|短语|字符串)/;
export const GENUINE_EPISODIC_CUE =
  /那次|那件事|上次我们|之前我们|当时我们|你还记得|记不记得|跟我约定|答应过我/;

export const DEFAULT_HALF_LIFE_HOURS = 120;
export const DECAY_POLICY_FLOORS = Object.freeze({
  immune: 1.0,
  slow: 0.75,
  standard: 0.25,
});
export const DEFAULT_DECAY_FLOOR = DECAY_POLICY_FLOORS.standard;
export const DEFAULT_MIN_TRIGGER = 0.15;
export const DEFAULT_MIN_TAGLESS_TEXT_SCORE = 0.38;
export const CAUSALITY_TOLERANCE_MS = 60_000;

const SEMANTIC_HIGH_BAND_IDS = new WeakMap();

/** 仅在进程内存内读取语义高段过门 ID，不进入公开诊断或审计序列化对象。 */
export function getSemanticHighBandIds(semanticMeta) {
  if (!semanticMeta || typeof semanticMeta !== 'object') return [];
  return SEMANTIC_HIGH_BAND_IDS.get(semanticMeta) ?? [];
}

/** 解析合法正时间戳（毫秒），非法或非正值返回 NaN。 */
export function parseValidOccurredMs(raw) {
  if (raw === null || raw === undefined || raw === '') return Number.NaN;
  const ms = toMs(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : Number.NaN;
}

/** 时间因果闸门：判断发生时间是否明显超出当前时间允许误差（默认 60 秒）。 */
export function isFutureTimestamp(occurredMs, nowMs = Date.now(), toleranceMs = CAUSALITY_TOLERANCE_MS) {
  return Number.isFinite(occurredMs) && Number.isFinite(nowMs) && occurredMs > nowMs + toleranceMs;
}

/** 根据支流 decay_policy 映射衰减下限（缺省回退 standard=0.25；若调用方显式指定 decayFloor 且支流未设策略则尊重显式值）。 */
export function resolveDecayFloor(tributary, explicitDecayFloor) {
  const policy = String(tributary?.decay_policy ?? '').trim().toLowerCase();
  if (policy && Object.prototype.hasOwnProperty.call(DECAY_POLICY_FLOORS, policy)) {
    return DECAY_POLICY_FLOORS[policy];
  }
  if (Number.isFinite(Number(explicitDecayFloor))) {
    return Number(explicitDecayFloor);
  }
  return DECAY_POLICY_FLOORS.standard;
}

const STOP_CHARS = new Set([
  ...'的了是在有和就也都吗呢吧啊呀哦嗯什么哪谁怎么为这那个一我你他她它们会要想说到去来上下里外好不没很太更最得地着过呗跟把被让给对从向再又只还才就时候天日月份点秒周早年晚昨今明'.split(''),
]);

/** 日常高频停用二字词：不作为无标签纯文本召回的触发依据。 */
export const STOP_BIGRAMS = new Set([
  '自己', '不是', '开了', '打开', '已经', '可以', '现在', '这个', '那个', '意思',
  '怎么', '知道', '没有', '还是', '就是', '其实', '觉得', '一下', '一点', '东西',
  '事情', '时候', '这里', '那里', '这样', '那样', '什么', '为什么', '因为', '所以',
  '如果', '或者', '然后', '而且', '不过', '只是', '起来', '出来', '进去', '过来',
  '过去', '上去', '下去', '回来', '回去', '今天', '明天', '昨天', '上午', '下午',
  '晚上', '早上', '刚才', '之前', '以后', '之后', '随便', '看看', '说说', '不能',
  '不要', '不会', '不用', '直接', '一起', '开始', '结束', '问题', '地方', '可能',
  '应该', '准备', '刚才', '到底', '别的', '其他',
]);

const norm = (s) =>
  String(s ?? '')
    .replace(/\s+/g, '')
    .replace(/[，。！？、；：""''（）《》【】…·—\-.,!?;:'"()<>\[\]]/g, '')
    .toLowerCase();

function contentChars(text) {
  return [...String(text ?? '')].filter((c) => /[\u4e00-\u9fff]/.test(c) && !STOP_CHARS.has(c));
}

/** 仅从连续中文字符片段中提取中文二元组，不切分英文字母。 */
function cjkBigrams(s) {
  const m = new Map();
  const chunks = String(s ?? '').match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const chunk of chunks) {
    if (chunk.length < 2) continue;
    for (let i = 0; i < chunk.length - 1; i += 1) {
      const g = chunk.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
  }
  return m;
}

/** 提取有实质语义的查询中文二元组（剔除双虚字与 STOP_BIGRAMS 高频日常词）。 */
function queryCjkBigrams(text) {
  const out = [];
  for (const [g, n] of cjkBigrams(text)) {
    if (STOP_BIGRAMS.has(g)) continue;
    const [a, b] = [...g];
    if (STOP_CHARS.has(a) && STOP_CHARS.has(b)) continue;
    out.push([g, n]);
  }
  return out;
}

/** 提取完整英文/数字单词（长度 >= 3，忽略大小写）。 */
function asciiWords(text) {
  const matches = String(text ?? '').toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
  return new Set(matches);
}

/** 判断标签是否命中文本：纯 ASCII 标签按完整单词边界匹配，中文标签按规范化子串匹配。 */
function tagMatchesText(tag, rawText, normText) {
  const cleanTag = String(tag ?? '').trim();
  if (!cleanTag) return false;
  if (/^[a-z0-9_.\-]+$/i.test(cleanTag)) {
    const escaped = cleanTag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
    return re.test(String(rawText ?? ''));
  }
  const nt = norm(cleanTag);
  return Boolean(nt && normText && normText.includes(nt));
}

function clamp(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

/**
 * 判断查询是否属于「元讨论 / 禁语清单 / 字面词规则讨论 / 代码测试字符串」。
 */
export function isMetaOrLiteralQuery(query = '') {
  const s = String(query ?? '').trim();
  if (!s) return false;
  if (GENUINE_EPISODIC_CUE.test(s)) return false;
  return META_DISCUSSION_CUE.test(s) || LITERAL_WORD_REF_CUE.test(s);
}

/** 情绪峰值（0~1）与重要度（1~5）合成湍流强度因子，归一化在 [0.475, 1.0]。 */
export function computeIntensity(emotionPeak = 0, importance = 3) {
  const e = clamp(emotionPeak, 0, 1);
  const imp = clamp(importance, 1, 5);
  const emotionFactor = 0.5 + 0.5 * e;
  const importanceFactor = 0.45 + (0.55 * (imp - 1)) / 4;
  return Number((0.5 * emotionFactor + 0.5 * importanceFactor).toFixed(4));
}

/**
 * 以有效的 last_recalled_at 为首选衰减起点；
 * 若 last_recalled_at 为 null、0、负数、非法字符串或异常值导致 describeGap 失败，
 * 自动稳定回退到有效的 occurred_at 计算衰减。
 */
export function computeTimeDecay(tributary, {
  nowMs = Date.now(),
  halfLifeHours = DEFAULT_HALF_LIFE_HOURS,
  decayFloor,
} = {}) {
  const effectiveFloor = resolveDecayFloor(tributary, decayFloor);
  const occurredRaw = tributary?.occurred_at ?? null;
  const occurredGap = describeGap({ lastAt: occurredRaw, nowMs });

  const recalledRaw = tributary?.last_recalled_at;
  const hasRecalledField = recalledRaw !== null && recalledRaw !== undefined && recalledRaw !== '';
  const recalledGap = hasRecalledField ? describeGap({ lastAt: recalledRaw, nowMs }) : null;

  let anchorRaw = null;
  let anchorGap = null;
  let fellBackToOccurredAt = false;

  // 先在支流自身 last_recalled_at 与 occurred_at 间取有效基准
  if (recalledGap?.ok && (!occurredGap.ok || toMs(recalledRaw) >= toMs(occurredRaw))) {
    anchorRaw = recalledRaw;
    anchorGap = recalledGap;
  } else if (occurredGap.ok) {
    anchorRaw = occurredRaw;
    anchorGap = occurredGap;
    fellBackToOccurredAt = hasRecalledField;
  } else {
    anchorRaw = hasRecalledField ? recalledRaw : occurredRaw;
    anchorGap = recalledGap ?? occurredGap;
  }

  if (!anchorGap || !anchorGap.ok) {
    return {
      decay: effectiveFloor,
      decayFloor: effectiveFloor,
      decayPolicy: String(tributary?.decay_policy ?? 'standard').trim().toLowerCase() || 'standard',
      ageHours: Number.POSITIVE_INFINITY,
      anchorAt: anchorRaw,
      fellBackToOccurredAt,
      relativeTime: '未知',
      occurredRelativeTime: occurredGap.ok ? occurredGap.text : '未知',
      timeAnchor: {
        ok: false,
        text: '未知',
        reason: anchorGap?.reason ?? '没有有效时间戳',
        occurredText: occurredGap.ok ? occurredGap.text : '未知',
        lastRecalledText: recalledGap ? (recalledGap.ok ? recalledGap.text : '未知') : null,
      },
    };
  }

  const anchorMs = toMs(anchorRaw);
  const ageHours = Math.max(0, (nowMs - anchorMs) / 3_600_000);
  const hl = Math.max(1, Number(halfLifeHours) || DEFAULT_HALF_LIFE_HOURS);
  const rawDecay = Math.pow(0.5, ageHours / hl);
  const decay = Number(Math.max(effectiveFloor, rawDecay).toFixed(4));

  return {
    decay,
    decayFloor: effectiveFloor,
    decayPolicy: String(tributary?.decay_policy ?? 'standard').trim().toLowerCase() || 'standard',
    ageHours: Number(ageHours.toFixed(4)),
    anchorAt: anchorRaw,
    fellBackToOccurredAt,
    relativeTime: anchorGap.text,
    occurredRelativeTime: occurredGap.ok ? occurredGap.text : '未知',
    timeAnchor: {
      ok: true,
      text: anchorGap.text,
      occurredText: occurredGap.ok ? occurredGap.text : '未知',
      lastRecalledText: recalledGap ? (recalledGap.ok ? recalledGap.text : '未知') : null,
    },
  };
}

// 同一次召回的输入不会随支流变动；只在本次规则匹配中复用，不跨轮缓存。
function prepareRuleQuery(query, matchedTags) {
  const normMatchedSet = new Set(
    (Array.isArray(matchedTags) ? matchedTags : [])
      .map((t) => norm(t))
      .filter(Boolean),
  );
  const normQuery = norm(query);
  const qBigrams = queryCjkBigrams(query);
  const bigTotal = qBigrams.reduce((total, [, count]) => total + count, 0);
  return {
    query,
    normMatchedSet,
    normQuery,
    qBigrams,
    bigTotal,
    qWords: asciiWords(query),
    qChars: new Set(contentChars(query)),
  };
}

/** 计算单条支流的标签命中与查询文本相关度（V0.2 误报校准版）。 */
export function evaluateTrigger(tributary, { matchedTags = [], query = '' } = {}) {
  return scoreRuleTrigger(tributary, prepareRuleQuery(query, matchedTags));
}

function scoreRuleTrigger(tributary, { query, normMatchedSet, normQuery, qBigrams, bigTotal, qWords, qChars }) {
  const itemTags = Array.isArray(tributary?.tags)
    ? tributary.tags.map((t) => String(t ?? '').trim()).filter(Boolean)
    : [];

  const hitTags = [];
  for (const tag of itemTags) {
    const nt = norm(tag);
    if (!nt) continue;
    if (normMatchedSet.has(nt) || tagMatchesText(tag, query, normQuery)) {
      hitTags.push(tag);
    }
  }

  const tagScore = hitTags.length > 0
    ? Math.min(1, 0.75 + 0.125 * (hitTags.length - 1))
    : 0;

  let textScore = 0;
  let cjkBigramHits = 0;
  let asciiWordHits = 0;

  if (normQuery) {
    const candidateRaw = [
      ...itemTags,
      tributary?.summary ?? '',
      tributary?.text ?? '',
      tributary?.quote ?? '',
    ].join(' ');
    const normCand = norm(candidateRaw);
    if (normCand) {
      // 1. 中文有效二元组匹配（已剔除 STOP_BIGRAMS 与双虚字）
      const cBigrams = cjkBigrams(candidateRaw);
      let bigHitCount = 0;
      for (const [g, n] of qBigrams) {
        const matched = Math.min(n, cBigrams.get(g) ?? 0);
        if (matched > 0) {
          cjkBigramHits += 1;
          bigHitCount += matched;
        }
      }
      const bigramCoverage = bigTotal ? bigHitCount / bigTotal : 0;

      // 2. 英文/数字完整单词匹配（长度 >= 3，不拆 2 字母切片）
      const cWords = asciiWords(candidateRaw);
      for (const w of qWords) {
        if (cWords.has(w)) asciiWordHits += 1;
      }
      const wordCoverage = qWords.size ? asciiWordHits / qWords.size : 0;

      // 3. 中文内容字覆盖率
      const cChars = new Set(contentChars(candidateRaw));
      let charHit = 0;
      for (const ch of qChars) {
        if (cChars.has(ch)) charHit += 1;
      }
      const charCoverage = qChars.size ? charHit / qChars.size : 0;

      // 无标签命中时，必须至少命中 2 个有效中文二字词 或 1 个完整英文单词
      if (cjkBigramHits >= 2 || asciiWordHits >= 1) {
        textScore = Math.max(0.85 * bigramCoverage, 0.85 * wordCoverage, 0.5 * charCoverage);
        if (normCand.includes(normQuery) && (qChars.size >= 3 || asciiWordHits >= 1)) {
          textScore = Math.max(textScore, 0.92);
        }
      }
    }
  }

  const triggerScore = Number(Math.max(tagScore, textScore).toFixed(4));
  return {
    hitTags,
    tagScore: Number(tagScore.toFixed(4)),
    textScore: Number(textScore.toFixed(4)),
    cjkBigramHits,
    asciiWordHits,
    triggerScore,
  };
}

/** 渲染召回支流的精简提示词片段（时间标签严格锚定 occurredRelativeTime 真实发生时间，绝不拿唤醒时间冒充）。 */
export function renderRiverRecallRows(items = [], { max = 5, maxChars = 600 } = {}) {
  const lines = [];
  let used = 0;
  for (const x of items.slice(0, max)) {
    const t = x.tributary ?? {};
    const timeTag = x.occurredRelativeTime ?? '未知';
    const modeTag = x.readOnlyQuote ? '仅原话参考·已截流' : '支流';
    const tagText = Array.isArray(t.tags) && t.tags.length ? `［${t.tags.join('/')}］` : '';
    const bodyText = String(t.summary || t.text || '').trim();
    const quoteText = String(t.quote ?? '').trim();
    const quotePart = quoteText && !bodyText.includes(quoteText)
      ? `｜原话「${quoteText.slice(0, 45)}」`
      : '';
    const desc = [tagText, bodyText].filter(Boolean).join(' ') || t.id;
    const line = `- 〔${modeTag}｜${timeTag}〕${desc}${quotePart}`;
    if (used + line.length > maxChars) break;
    lines.push({ item: x, line });
    used += line.length;
  }
  return lines;
}

export function renderRiverRecall(items, options) {
  return renderRiverRecallRows(items, options).map(({ line }) => line).join('\n');
}

/**
 * 支流召回主入口（纯只读，不修改 recall_count）。
 * V0.3 新增双路并行语义召回：
 *   - semanticMode: 'off' | 'shadow' | 'active'（默认 'off'）
 *   - 入口先走缺会话、240字超长、元讨论短路，超长文本 0 次调用 Embedding；
 *   - 语义通道与规则通道统一过 conversation、flow_state==='active'、因果门、intensity × decay 与 T_final；
 *   - shadow 模式对外返回与 V0.2.1 100% 一致的 items / prompt，仅把语义比较与审计数据挂在 semantic 字段。
 */
export async function recallTributaries({
  conversation,
  matchedTags = [],
  query = '',
  nowMs = Date.now(),
  allowDampedQuote = false,
  halfLifeHours = DEFAULT_HALF_LIFE_HOURS,
  decayFloor,
  minTriggerScore = DEFAULT_MIN_TRIGGER,
  minTaglessTextScore = DEFAULT_MIN_TAGLESS_TEXT_SCORE,
  maxQueryChars = 240,
  limit = 6,
  root,
  retrievalBudget = null,
  semanticMode = 'off',
  semanticOptions = {},
  rerankMode = 'off',
  rerankOptions = {},
  signal = null,
  deadlineMs = 0,
  prefetchedTributaries = null,
  deletionIndex = null,
  deletionRoot,
} = {}) {
  const isCancelled = () => Boolean(signal?.aborted) || (deadlineMs > 0 && performance.now() >= deadlineMs);
  if (isCancelled()) {
    return { items: [], prompt: '', blocked: [], degraded: true, cancelled: true, skippedReason: 'recall_cancelled' };
  }
  const mode = ['off', 'shadow', 'active'].includes(String(semanticMode ?? '').trim().toLowerCase())
    ? String(semanticMode).trim().toLowerCase()
    : 'off';
  const rMode = ['off', 'shadow', 'active'].includes(String(rerankMode ?? '').trim().toLowerCase())
    ? String(rerankMode).trim().toLowerCase()
    : 'off';

  const conv = String(conversation ?? '').trim();
  // 会话隔离 fail-closed：未提供 conversation 时直接返回空
  if (!conv) {
    return { items: [], prompt: '', blocked: [], metaFiltered: false };
  }

  // V0.2.1 限长保护：防止整段粘贴文档/底稿/代码触发假阳性召回（超长一律 0 次 Embedding / 0 次 Rerank）
  const trimmedQuery = String(query ?? '').trim();
  if (Number.isFinite(maxQueryChars) && maxQueryChars > 0 && trimmedQuery.length > maxQueryChars) {
    return {
      items: [],
      prompt: '',
      blocked: [],
      metaFiltered: false,
      skippedReason: 'query_too_long',
      ...(mode !== 'off'
        ? {
            semantic: {
              mode,
              calledEmbedding: false,
              degraded: false,
              skippedReason: 'query_too_long',
              elapsedMs: 0,
              shadowItems: [],
              topCandidates: [],
            },
          }
        : {}),
      ...(rMode !== 'off'
        ? {
            rerank: {
              mode: rMode,
              calledRerank: false,
              degraded: false,
              timedOut: false,
              skippedReason: 'query_too_long',
              reason: null,
              elapsedMs: 0,
              candidates: [],
              rerankPassedIds: [],
            },
          }
        : {}),
    };
  }

  // V0.2 元讨论 / 禁语清单 / 字面词规则讨论防误触闸门
  if (isMetaOrLiteralQuery(query)) {
    return {
      items: [],
      prompt: '',
      blocked: [],
      metaFiltered: true,
      ...(mode !== 'off'
        ? {
            semantic: {
              mode,
              calledEmbedding: false,
              degraded: false,
              skippedReason: 'meta_filtered',
              elapsedMs: 0,
              shadowItems: [],
              topCandidates: [],
            },
          }
        : {}),
      ...(rMode !== 'off'
        ? {
            rerank: {
              mode: rMode,
              calledRerank: false,
              degraded: false,
              timedOut: false,
              skippedReason: 'meta_filtered',
              reason: null,
              elapsedMs: 0,
              candidates: [],
              rerankPassedIds: [],
            },
          }
        : {}),
    };
  }

  let activeDeletionIndex = deletionIndex;
  if (!activeDeletionIndex) {
    try {
      activeDeletionIndex = await loadDeletionIndex({ root: deletionRoot ?? root, readOnly: true });
    } catch (error) {
      return {
        items: [],
        prompt: '',
        blocked: [],
        degraded: true,
        skippedReason: 'deletion_ledger_unavailable',
        deletionError: error?.code || 'DELETION_LEDGER_ERROR',
      };
    }
  }

  let all;
  if (Array.isArray(prefetchedTributaries)) {
    all = prefetchedTributaries;
  } else {
    const store = createRiverStore({ root });
    try {
      all = await store.listAllTributaries();
    } catch (error) {
      return {
        items: [],
        prompt: '',
        blocked: [],
        degraded: true,
        skippedReason: 'river_state_unavailable',
        stateError: error.code || 'INVALID_RIVER_STATE',
      };
    }
  }
  if (isCancelled()) {
    return { items: [], prompt: '', blocked: [], degraded: true, cancelled: true, skippedReason: 'recall_cancelled' };
  }
  const asksQuote = ASKS_QUOTE.test(String(query ?? ''));

  // 1. 统一前置隔离：按 conversation / 因果门 / flow_state 过滤，并保留本轮快照 Map 供末尾二次校验
  const activePool = [];
  const ruleEligiblePool = [];
  const activeSnapshotById = new Map();
  const blocked = [];

  for (let i = 0; i < all.length; i += 1) {
    if ((i & 15) === 0 && isCancelled()) {
      return { items: [], prompt: '', blocked: [], degraded: true, cancelled: true, skippedReason: 'recall_cancelled' };
    }
    if ((i & 15) === 0 && retrievalBudget?.remaining() === 0) break;
    const trib = all[i];
    if (trib.conversation !== conv) continue;

    if (isTributaryDeleted(activeDeletionIndex, trib, { conversation: conv })) {
      blocked.push({
        id: trib.id,
        flow_state: trib.flow_state,
        reason: '已被删除账本排除',
      });
      continue;
    }

    // 校准 3：时间因果闸门 —— 拒绝召回在当前 nowMs 尚未发生的未来支流
    const occurredMs = toMs(trib.occurred_at);
    if (isFutureTimestamp(occurredMs, nowMs, CAUSALITY_TOLERANCE_MS)) {
      blocked.push({
        id: trib.id,
        flow_state: trib.flow_state,
        reason: '未来时间戳(尚未发生)',
      });
      continue;
    }

    if (trib.flow_state === 'merged') {
      blocked.push({ id: trib.id, flow_state: 'merged', reason: '已合流(merged)，不参与支流召回' });
      continue;
    }

    // 非破坏式失效过滤：valid_to <= nowMs 视同 damped 拦截（保留原记录不删除，绝不进粗排或 Rerank）
    if (trib.superseded_by || isTributaryExpired(trib, nowMs)) {
      blocked.push({
        id: trib.id,
        flow_state: trib.flow_state,
        valid_to: trib.valid_to,
        superseded_by: trib.superseded_by ?? null,
        reason: `已过有效期(valid_to=${trib.valid_to})`,
      });
      continue;
    }

    if (trib.flow_state === 'damped') {
      if (allowDampedQuote && asksQuote) {
        // 仅规则路径的只读原话例外，绝不进入语义通道
        ruleEligiblePool.push({ trib, readOnlyQuote: true });
      } else {
        blocked.push({
          id: trib.id,
          flow_state: 'damped',
          reason: `已截流(damped)${trib.state_reason ? `：${trib.state_reason}` : ''}`,
        });
      }
      continue;
    }

    if (trib.flow_state !== 'active') {
      continue;
    }

    activePool.push(trib);
    activeSnapshotById.set(trib.id, trib);
    ruleEligiblePool.push({ trib, readOnlyQuote: false });
  }

  // 2. 启动语义通道（仅当 semanticMode !== 'off' 且存在活跃支流时异步并行计算）
  const tCos = Number.isFinite(Number(semanticOptions?.tCos))
    ? Number(semanticOptions.tCos)
    : DEFAULT_T_COS;
  const tCosMid = Number.isFinite(Number(semanticOptions?.tCosMid))
    ? Number(semanticOptions.tCosMid)
    : DEFAULT_T_COS_MID;
  const marginMin = Number.isFinite(Number(semanticOptions?.marginMin))
    ? Number(semanticOptions.marginMin)
    : DEFAULT_MARGIN_MIN;
  const baseDecayFloorForCap = Number.isFinite(Number(decayFloor))
    ? Number(decayFloor)
    : DEFAULT_DECAY_FLOOR;
  const maxAllowedTFinal =
    0.475 * baseDecayFloorForCap * Math.min(0.75, Math.max(minTriggerScore, minTaglessTextScore));
  const rawTFinal = Number.isFinite(Number(semanticOptions?.tFinal))
    ? Number(semanticOptions.tFinal)
    : DEFAULT_T_FINAL;
  const effectiveTFinal = Math.min(rawTFinal, maxAllowedTFinal);

  const scoreSemantic = () => scoreTributariesSemantically({
    query: trimmedQuery,
    activeTributaries: activePool,
    root,
    cachePath: semanticOptions?.cachePath,
    cache: semanticOptions?.cache,
    model: semanticOptions?.model ?? DEFAULT_SEMANTIC_MODEL,
    tCos,
    tCosMid,
    marginMin,
    timeoutMs: semanticOptions?.timeoutMs ?? DEFAULT_SEMANTIC_TIMEOUT_MS,
    embedFn: semanticOptions?.embedFn,
    cosineFn: semanticOptions?.cosineFn,
    retrievalBudget,
  });
  const timedOutSemantic = { ok: false, degraded: true, timedOut: true, skippedReason: 'retrieval_deadline' };
  const semanticPromise = mode !== 'off' && activePool.length > 0
    ? retrievalBudget
      ? retrievalBudget.hasTime() ? retrievalBudget.run(scoreSemantic, timedOutSemantic) : Promise.resolve(timedOutSemantic)
      : scoreSemantic()
    : Promise.resolve(null);

  // 3. 规则通道照常计算（与 V0.2.1 100% 一致）
  const ruleCandidates = [];
  const ruleById = new Map();
  let preparedQuery;

  for (let idx = 0; idx < ruleEligiblePool.length; idx += 1) {
    if ((idx & 15) === 0 && isCancelled()) {
      return { items: [], prompt: '', blocked: [], degraded: true, cancelled: true, skippedReason: 'recall_cancelled' };
    }
    if ((idx & 15) === 0 && retrievalBudget?.remaining() === 0) break;
    const { trib, readOnlyQuote } = ruleEligiblePool[idx];
    preparedQuery ??= prepareRuleQuery(query, matchedTags);
    const trig = scoreRuleTrigger(trib, preparedQuery);
    let rulePassed = true;
    if (trig.hitTags.length === 0) {
      // 无标签命中时：要求 textScore >= minTaglessTextScore (0.38) 且至少命中 2 个有效中文二元组或 1 个完整英文词
      const hasEnoughEvidence = trig.cjkBigramHits >= 2 || trig.asciiWordHits >= 1;
      if (!hasEnoughEvidence || trig.textScore < Math.max(minTriggerScore, minTaglessTextScore)) {
        rulePassed = false;
      }
    }
    if (!rulePassed) continue;

    const intensity = computeIntensity(trib.emotion_peak, trib.importance);
    const decayInfo = computeTimeDecay(trib, {
      nowMs,
      halfLifeHours,
      decayFloor,

    });
    const rawScore = trig.triggerScore * intensity * decayInfo.decay;
    const score = Number(rawScore.toFixed(6));

    const item = {
      id: trib.id,
      tributary: trib,
      hitTags: trig.hitTags,
      tagScore: trig.tagScore,
      textScore: trig.textScore,
      triggerScore: trig.triggerScore,
      intensity,
      decay: decayInfo.decay,
      ageHours: decayInfo.ageHours,
      score,
      rawScore,
      anchorAt: decayInfo.anchorAt,
      fellBackToOccurredAt: decayInfo.fellBackToOccurredAt,
      relativeTime: decayInfo.relativeTime,
      occurredRelativeTime: decayInfo.occurredRelativeTime,
      timeAnchor: decayInfo.timeAnchor,
      readOnlyQuote,
      eligibleForEffectiveRecall: !readOnlyQuote && trib.flow_state === 'active',
    };
    ruleCandidates.push(item);
    ruleById.set(trib.id, item);
  }

  ruleCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.ageHours - b.ageHours;
  });

  const rulePicked = ruleCandidates.slice(0, Math.max(1, limit)).map(({ rawScore, ...rest }) => rest);
  const rulePrompt = renderRiverRecall(rulePicked);

  if (mode === 'off') {
    return {
      items: rulePicked,
      prompt: rulePrompt,
      blocked,
      metaFiltered: false,
    };
  }

  // 4. 等待语义通道（自带 300ms 硬超时），超时/报错/无有效缓存时静默降级回 V0.2.1 规则结果
  const semRes = await semanticPromise;
  if (!semRes || !semRes.ok || semRes.degraded) {
    return {
      items: rulePicked,
      prompt: rulePrompt,
      blocked,
      metaFiltered: false,
      semantic: {
        mode,
        calledEmbedding: Boolean(semRes?.calledEmbedding),
        degraded: Boolean(semRes?.degraded),
        timedOut: Boolean(semRes?.timedOut),
        skippedReason: semRes?.skippedReason ?? null,
        error: semRes?.error ?? null,
        elapsedMs: semRes?.elapsedMs ?? 0,
        tCos,
        tCosMid,
        marginMin,
        top1Margin: semRes?.top1Margin ?? null,
        tFinal: effectiveTFinal,
        ruleIds: rulePicked.map((x) => x.id),
        fusedIds: rulePicked.map((x) => x.id),
        semanticAddedIds: [],
        topCandidates: semRes?.topCandidates ?? [],
        shadowItems: [],
      },
    };
  }

  // 5. 双路并集融合（R = 规则过门分, V = 0.45 * C if C >= T_cos else 0, score = max(R, V) * intensity * decay）
  //    并按本轮支流快照二次校验 flow_state === 'active'（damped/merged/未知状态绝不可混入）
  const fusedMap = new Map();

  // 先纳入规则路结果（含只读原话例外）
  for (const rItem of ruleCandidates) {
    const semEntry = !rItem.readOnlyQuote ? semRes.scoresById.get(rItem.id) : null;
    const vScore = semEntry?.passedThreshold ? semEntry.semanticTrigger : 0;
    const effectiveTrigger = Math.max(rItem.triggerScore, vScore);
    const rawFusedScore = effectiveTrigger * rItem.intensity * rItem.decay;
    if (!rItem.readOnlyQuote && rawFusedScore < effectiveTFinal) continue;
    fusedMap.set(rItem.id, {
      ...rItem,
      triggerScore: Number(effectiveTrigger.toFixed(4)),
      semanticCosine: semEntry ? semEntry.cosine : null,
      semanticTrigger: Number(vScore.toFixed(4)),
      matchedBy: vScore > 0 ? 'both' : 'rule',
      score: Number(rawFusedScore.toFixed(6)),
      rawFusedScore,
    });
  }

  // 再合并语义路新增命中（仅限本轮快照中 flow_state === 'active' 且 conversation 精确一致的支流）
  const semanticOnlyCandidates = [];
  for (const [id, semEntry] of semRes.scoresById.entries()) {
    if (!semEntry.passedThreshold) continue;
    const snap = activeSnapshotById.get(id);
    if (!snap || snap.conversation !== conv || snap.flow_state !== 'active') continue;
    if (fusedMap.has(id)) continue;

    const intensity = computeIntensity(snap.emotion_peak, snap.importance);
    const decayInfo = computeTimeDecay(snap, {
      nowMs,
      halfLifeHours,
      decayFloor,

    });
    const rawFusedScore = semEntry.semanticTrigger * intensity * decayInfo.decay;
    if (rawFusedScore < effectiveTFinal) continue;

    const item = {
      id: snap.id,
      tributary: snap,
      hitTags: [],
      tagScore: 0,
      textScore: 0,
      triggerScore: Number(semEntry.semanticTrigger.toFixed(4)),
      semanticCosine: semEntry.cosine,
      semanticTrigger: Number(semEntry.semanticTrigger.toFixed(4)),
      matchedBy: 'semantic',
      intensity,
      decay: decayInfo.decay,
      ageHours: decayInfo.ageHours,
      score: Number(rawFusedScore.toFixed(6)),
      rawFusedScore,
      anchorAt: decayInfo.anchorAt,
      fellBackToOccurredAt: decayInfo.fellBackToOccurredAt,
      relativeTime: decayInfo.relativeTime,
      occurredRelativeTime: decayInfo.occurredRelativeTime,
      timeAnchor: decayInfo.timeAnchor,
      readOnlyQuote: false,
      eligibleForEffectiveRecall: true,
    };
    fusedMap.set(id, item);
    semanticOnlyCandidates.push(item);
  }

  const fusedAll = [...fusedMap.values()];
  fusedAll.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.ageHours - b.ageHours;
  });

  const fusedPicked = fusedAll
    .slice(0, Math.max(1, limit))
    .map(({ rawScore, rawFusedScore, ...rest }) => rest);
  const fusedPrompt = renderRiverRecall(fusedPicked);

  const semanticMeta = {
    mode,
    calledEmbedding: semRes.calledEmbedding,
    degraded: false,
    timedOut: false,
    skippedReason: semRes.skippedReason,
    error: null,
    elapsedMs: semRes.elapsedMs,
    embedElapsedMs: semRes.embedElapsedMs ?? null,
    model: semRes.model ?? null,
    dims: semRes.dims ?? null,
    tCos,
    tCosMid,
    marginMin,
    top1Margin: semRes.top1Margin ?? null,
    tFinal: effectiveTFinal,
    ruleIds: rulePicked.map((x) => x.id),
    fusedIds: fusedPicked.map((x) => x.id),
    semanticAddedIds: semanticOnlyCandidates.map((x) => x.id),
    topCandidates: semRes.topCandidates,
    shadowItems: fusedPicked.map((x) => ({
      id: x.id,
      matchedBy: x.matchedBy,
      score: x.score,
      semanticCosine: x.semanticCosine,
      triggerScore: x.triggerScore,
      decay: x.decay,
    })),
  };
  SEMANTIC_HIGH_BAND_IDS.set(
    semanticMeta,
    [...semRes.scoresById.values()]
      .filter((entry) => entry.passReason === 'high_cosine')
      .map((entry) => entry.id),
  );

  // 6. 可选云端轻量 Rerank 精排（严格位于 240字短路、元讨论门与 flow_state==='active' 过滤之后）
  let rerankMeta = null;
  let finalActivePicked = fusedPicked;
  let finalActivePrompt = fusedPrompt;

  if (rMode !== 'off' && retrievalBudget && !retrievalBudget.hasTime()) {
    rerankMeta = { mode: rMode, calledRerank: false, skippedReason: 'retrieval_deadline' };
  } else if (rMode !== 'off') {
    const rerankPreCos = Number.isFinite(Number(rerankOptions?.preCos))
      ? Number(rerankOptions.preCos)
      : DEFAULT_RERANK_PRE_COS;
    const rerankMinCandCos = Number.isFinite(Number(rerankOptions?.minCandidateCos))
      ? Number(rerankOptions.minCandidateCos)
      : DEFAULT_RERANK_MIN_CANDIDATE_COS;
    const rerankTopK = Number.isFinite(Number(rerankOptions?.topK)) && Number(rerankOptions.topK) > 0
      ? Math.floor(Number(rerankOptions.topK))
      : DEFAULT_RERANK_TOP_K;
    const rerankThreshold = Number.isFinite(Number(rerankOptions?.threshold))
      ? Number(rerankOptions.threshold)
      : DEFAULT_RERANK_THRESHOLD;
    const rerankTimeoutMs = Number.isFinite(Number(rerankOptions?.timeoutMs)) && Number(rerankOptions.timeoutMs) > 0
      ? Number(rerankOptions.timeoutMs)
      : DEFAULT_RERANK_TIMEOUT_MS;

    const rankedActive = Array.isArray(semRes.rankedCandidates)
      ? semRes.rankedCandidates
      : (semRes.topCandidates ?? []).map((x) => ({ ...x, rawCosine: x.cosine }));
    const top1Cos = Number(rankedActive[0]?.rawCosine ?? 0);

    if (!semRes.calledEmbedding || rankedActive.length === 0) {
      rerankMeta = {
        mode: rMode,
        calledRerank: false,
        degraded: false,
        timedOut: false,
        skippedReason: semRes.skippedReason || 'no_embedding_candidates',
        reason: null,
        elapsedMs: 0,
        preCos: rerankPreCos,
        threshold: rerankThreshold,
        topK: rerankTopK,
        top1Cosine: Number(top1Cos.toFixed(6)),
        candidates: [],
        rerankPassedIds: [],
      };
    } else if (top1Cos < rerankPreCos) {
      rerankMeta = {
        mode: rMode,
        calledRerank: false,
        degraded: false,
        timedOut: false,
        skippedReason: 'below_pre_cos',
        reason: null,
        elapsedMs: 0,
        preCos: rerankPreCos,
        threshold: rerankThreshold,
        topK: rerankTopK,
        top1Cosine: Number(top1Cos.toFixed(6)),
        candidates: [],
        rerankPassedIds: [],
      };
    } else {
      // 仅取 flow_state === 'active' 且 cosine >= 0.48 的前 rerankTopK 条送入 Rerank
      const rerankInput = [];
      for (const c of rankedActive) {
        if (rerankInput.length >= rerankTopK) break;
        if (Number(c.rawCosine ?? c.cosine) < rerankMinCandCos) continue;
        const snap = activeSnapshotById.get(c.id);
        if (!snap || snap.conversation !== conv || snap.flow_state !== 'active') continue;
        rerankInput.push({
          trib: snap,
          cosine: c.cosine,
          rankBefore: rerankInput.length + 1,
        });
      }

      const rrRes = await rerankTributaries({
        query: trimmedQuery,
        candidates: rerankInput,
        timeoutMs: retrievalBudget?.cap(rerankTimeoutMs) ?? rerankTimeoutMs,
        baseUrl: rerankOptions?.baseUrl,
        model: rerankOptions?.model,
        apiKey: rerankOptions?.apiKey,
        env: rerankOptions?.env,
        fetchFn: rerankOptions?.fetchFn,
      });

      const decoratedCandidates = (rrRes.results ?? []).map((r) => ({
        id: r.id,
        cosine: r.cosine,
        relevanceScore: r.relevanceScore,
        rankBefore: r.rankBefore,
        rankAfter: r.rankAfter,
        rankDelta: r.rankDelta,
        passedThreshold: r.rawRelevanceScore >= rerankThreshold,
      }));
      const rerankPassedIds = decoratedCandidates
        .filter((c) => c.passedThreshold)
        .map((c) => c.id);

      rerankMeta = {
        mode: rMode,
        calledRerank: rrRes.calledRerank,
        degraded: rrRes.degraded,
        timedOut: Boolean(rrRes.timedOut),
        skippedReason: null,
        reason: rrRes.reason ?? null,
        elapsedMs: rrRes.elapsedMs ?? 0,
        model: rrRes.model ?? null,
        preCos: rerankPreCos,
        threshold: rerankThreshold,
        topK: rerankTopK,
        top1Cosine: Number(top1Cos.toFixed(6)),
        candidates: decoratedCandidates,
        rerankPassedIds,
      };

      // 仅当 rerank === 'active' 且未降级时，用精排结果接管语义路融合；降级时无感回退到 Embedding 两段式结果
      if (rMode === 'active' && rrRes.ok && !rrRes.degraded) {
        const rrFusedMap = new Map();
        for (const rItem of ruleCandidates) {
          const rrEntry = !rItem.readOnlyQuote ? rrRes.scoresById.get(rItem.id) : null;
          const vScore = rrEntry && rrEntry.rawRelevanceScore >= rerankThreshold
            ? SEMANTIC_WEIGHT * rrEntry.rawRelevanceScore
            : 0;
          const effectiveTrigger = Math.max(rItem.triggerScore, vScore);
          const rawFusedScore = effectiveTrigger * rItem.intensity * rItem.decay;
          if (!rItem.readOnlyQuote && rawFusedScore < effectiveTFinal) continue;
          rrFusedMap.set(rItem.id, {
            ...rItem,
            triggerScore: Number(effectiveTrigger.toFixed(4)),
            semanticCosine: semRes.scoresById.get(rItem.id)?.cosine ?? null,
            rerankScore: rrEntry ? rrEntry.relevanceScore : null,
            semanticTrigger: Number(vScore.toFixed(4)),
            matchedBy: vScore > 0 ? 'both' : 'rule',
            score: Number(rawFusedScore.toFixed(6)),
            rawFusedScore,
          });
        }

        for (const rrEntry of rrRes.results) {
          if (rrEntry.rawRelevanceScore < rerankThreshold) continue;
          const snap = activeSnapshotById.get(rrEntry.id);
          if (!snap || snap.conversation !== conv || snap.flow_state !== 'active') continue;
          if (rrFusedMap.has(rrEntry.id)) continue;

          const intensity = computeIntensity(snap.emotion_peak, snap.importance);
          const decayInfo = computeTimeDecay(snap, {
            nowMs,
            halfLifeHours,
            decayFloor,

          });
          const vScore = SEMANTIC_WEIGHT * rrEntry.rawRelevanceScore;
          const rawFusedScore = vScore * intensity * decayInfo.decay;
          if (rawFusedScore < effectiveTFinal) continue;

          rrFusedMap.set(rrEntry.id, {
            id: snap.id,
            tributary: snap,
            hitTags: [],
            tagScore: 0,
            textScore: 0,
            triggerScore: Number(vScore.toFixed(4)),
            semanticCosine: rrEntry.cosine,
            rerankScore: rrEntry.relevanceScore,
            semanticTrigger: Number(vScore.toFixed(4)),
            matchedBy: 'rerank',
            intensity,
            decay: decayInfo.decay,
            ageHours: decayInfo.ageHours,
            score: Number(rawFusedScore.toFixed(6)),
            rawFusedScore,
            anchorAt: decayInfo.anchorAt,
            fellBackToOccurredAt: decayInfo.fellBackToOccurredAt,
            relativeTime: decayInfo.relativeTime,
            occurredRelativeTime: decayInfo.occurredRelativeTime,
            timeAnchor: decayInfo.timeAnchor,
            readOnlyQuote: false,
            eligibleForEffectiveRecall: true,
          });
        }

        const rrAll = [...rrFusedMap.values()];
        rrAll.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.ageHours - b.ageHours;
        });
        finalActivePicked = rrAll
          .slice(0, Math.max(1, limit))
          .map(({ rawScore, rawFusedScore, ...rest }) => rest);
        finalActivePrompt = renderRiverRecall(finalActivePicked);
      }
    }
  }

  if (mode === 'active') {
    return {
      items: finalActivePicked,
      prompt: finalActivePrompt,
      blocked,
      metaFiltered: false,
      semantic: semanticMeta,
      ...(rerankMeta ? { rerank: rerankMeta } : {}),
    };
  }

  // shadow 模式：严格返回 V0.2.1 规则结果与渲染，不改变喂给模型的提示词
  return {
    items: rulePicked,
    prompt: rulePrompt,
    blocked,
    metaFiltered: false,
    semantic: semanticMeta,
    ...(rerankMeta ? { rerank: rerankMeta } : {}),
  };
}

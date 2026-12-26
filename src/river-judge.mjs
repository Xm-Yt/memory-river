/**
 * 记忆长河 V0.2 · 异步后置判定器（隔离沙盒 + 影子模式 · 安全加固版）
 *
 * V0.2 核心加固：
 *   1. 拆掉全局连坐截流：按分句（，。；！？\n）粒度对齐支流标签与截流/翻篇词，
 *      且分句不得包含「还没弄完/还欠着/明天补」等未完结信号，杜绝同一轮多事件连坐误杀。
 *   2. 过滤提问、否定与纯复述：对「你说的是…吗？」「不是…是…」「我没提…」一律不计入有效唤醒。
 *   3. LLM 建议降级 + 本地代码逐字证据强核验：
 *      - 唤醒建议必须带真实存在于 assistantText 的非空 assistant_quote（且非提问/否定句）；
 *      - 截流建议必须同时满足：bilateral_consensus === true、confidence >= 0.7、
 *        真实存在于 userText 的 user_quote、真实存在于 assistantText 的 assistant_quote。
 *      - 未通过本地核验的建议一律拦截并记入 rejected 列表，绝不改动账本。
 *   4. 单轮原子批量提交与只读审计开关（dryRun）：
 *      - 真实写入走 store.applyTurnDecisions 保证单轮「先截流、再唤醒」一次性原子落盘；
 *      - dryRun: true 时仅返回 wouldDamp / wouldRecall / rejected / promoteCandidates，零磁盘写入。
 */
import { createRiverStore } from './river-store.mjs';
import { isTemporaryExceptionText, resolveImmuneLimits } from './river-policy.mjs';
import { isDeleted, isTributaryDeleted, loadDeletionIndex } from './river-deletions.mjs';

const USER_DAMP_CUE =
  /有完没完|老是提|总提|别提了|别再提|别提|翻篇|早解决了|都解决了|已经解决了|过去的事|别翻旧账|算了不提/;
const ASSISTANT_DAMP_ACK =
  /划了|翻篇|不提了|不再提|不再翻|再翻这个|记下了不提|翻过去/;
const UNFINISHED_CUE =
  /还没弄完|还没做完|还没写完|还没改完|还没交|还没看|还没解决|还欠着|明天补|后天补|改天补|未解决|没弄完|接着弄|继续弄|留着|别划/;

const NEGATION_CUE =
  /不是|并不是|并非|没提|没有提|没说|没有说|不是说|不算|无关|没有这回事/;
const QUESTION_PREFIX_CUE =
  /你说的是|你是指|你问的是|指的是|什么叫|哪个/;

/** 判断一条支流是否满足主河道（长期记忆）晋升候选条件。 */
export function checkPromoteCandidate(tributary) {
  if (!tributary || tributary.flow_state !== 'active') {
    return { eligible: false, reason: '' };
  }
  const recallCount = Number(tributary.recall_count ?? 0);
  const emotionPeak = Number(tributary.emotion_peak ?? 0);
  const importance = Number(tributary.importance ?? 0);

  const byRecallCount = recallCount >= 3;
  const byHighTurbulence = emotionPeak >= 0.8 && importance >= 4;

  if (!byRecallCount && !byHighTurbulence) {
    return { eligible: false, reason: '' };
  }

  const reasons = [];
  if (byRecallCount) reasons.push(`有效唤醒达 ${recallCount} 次(>=3)`);
  if (byHighTurbulence) reasons.push(`高情绪重要度(emotion_peak=${emotionPeak}, importance=${importance})`);

  return {
    eligible: true,
    reason: reasons.join('；'),
  };
}

/** 按标点/换行切分语义分句，保留 body（原文精确子串）与尾随标点 punct。 */
export function splitClauses(text = '') {
  const s = String(text ?? '');
  if (!s.trim()) return [];
  const out = [];
  const re = /([^，。；！？!?;,\r\n]+)([，。；！？!?;,\r\n]*)/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const body = m[1].trim();
    const punct = m[2] || '';
    if (body) out.push({ body, punct });
  }
  return out;
}

/** 判断一个分句或引用片段是否属于提问确认或否定声明（不得算作有效唤醒）。 */
export function isQuestionOrNegationClause(clauseBody = '', trailingPunct = '') {
  const body = String(clauseBody ?? '').trim();
  const punct = String(trailingPunct ?? '');
  if (!body) return true;

  if (NEGATION_CUE.test(body)) return true;
  if (QUESTION_PREFIX_CUE.test(body)) return true;
  if ((/[？?]/.test(punct) || /[？?]$/.test(body)) && /[吗呢？?]$/.test(body + punct)) {
    return true;
  }
  if (/吗$/.test(body)) return true;
  return false;
}

/** 提取支流用于分句对齐的关键词集合（仅使用支流 tags 数组中显式列出的完整标签/别名，禁止自动拆切末尾 2 字通用后缀）。 */
function buildTributaryTokens(eligibleItems = []) {
  const tokensById = new Map();
  for (const item of eligibleItems) {
    const t = item.tributary ?? item;
    const id = String(item.id ?? t.id ?? '').trim();
    const tags = Array.isArray(t.tags)
      ? t.tags.map((x) => String(x ?? '').trim()).filter(Boolean)
      : [];
    tokensById.set(id, [...new Set(tags)]);
  }
  return tokensById;
}

/** 构造供轻量判定模型使用的结构化提示词（要求逐字原文证据）。 */
export function buildJudgePrompt({ userText = '', assistantText = '', eligibleItems = [] } = {}) {
  const candidates = eligibleItems.map((x) => {
    const t = x.tributary ?? x;
    return {
      id: String(x.id ?? t.id ?? ''),
      tags: Array.isArray(t.tags) ? t.tags : [],
      summary: String(t.summary || t.text || ''),
      quote: String(t.quote || ''),
    };
  });

  return [
    '你是「记忆长河」后置状态判定器。请根据本轮用户发言与助手回复，判断候选支流的状态变化，并附上逐字原文证据。',
    '只输出严格合法的 JSON，格式为：',
    '{',
    '  "recalled": [{"id": "被助手实质引用或延续讨论的支流id", "assistant_quote": "助手回复中的逐字原句片段", "confidence": 0.9}],',
    '  "damped": [{"id": "达成翻篇/截流共识不再提及的支流id", "reason": "截流原因", "user_quote": "用户发言中的逐字原句片段", "assistant_quote": "助手回复中的逐字原句片段", "bilateral_consensus": true, "confidence": 0.95}],',
    '  "superseded": [{"id": "已被本轮新说法长期取代/纠正的支流id（如偏好改变、事实纠错）", "reason": "取代原因", "user_quote": "用户发言中的逐字原句片段", "assistant_quote": "助手回复中的逐字原句片段", "confidence": 0.95}],',
    '  "notes": "简短说明"',
    '注意：临时例外（「今天破例」「就这一次」）不是取代，不要放入 superseded；翻篇别提属于 damped，不要与 superseded 混淆。',
    '}',
    '',
    `【用户发言】：${String(userText ?? '')}`,
    `【助手回复】：${String(assistantText ?? '')}`,
    `【候选支流】：${JSON.stringify(candidates)}`,
  ].join('\n');
}

/** 解析并规范化判定器输出；格式非法时抛出异常由外层 fail-safe 捕获。 */
export function parseJudgeOutput(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    const cleaned = raw
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!cleaned) throw new Error('llmJudge 返回空字符串');
    try {
      obj = JSON.parse(cleaned);
    } catch (parseErr) {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start >= 0 && end > start) {
        try {
          obj = JSON.parse(cleaned.slice(start, end + 1));
        } catch {
          throw parseErr;
        }
      } else {
        throw parseErr;
      }
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('llmJudge 返回结果不是有效 JSON 对象');
  }

  const hasRecalled = Array.isArray(obj.recalled) || Array.isArray(obj.recalled_ids);
  const hasDamped = Array.isArray(obj.damped);
  const hasSuperseded = Array.isArray(obj.superseded);
  if (!hasRecalled && !hasDamped && !hasSuperseded) {
    throw new Error('llmJudge JSON 缺少 recalled/recalled_ids、damped 或 superseded 数组字段');
  }

  const rawRecalledList = [
    ...(Array.isArray(obj.recalled) ? obj.recalled : []),
    ...(Array.isArray(obj.recalled_ids) ? obj.recalled_ids : []),
  ];

  const recalled = [];
  for (const r of rawRecalledList) {
    if (typeof r === 'string') {
      const id = r.trim();
      if (id) recalled.push({ id, assistant_quote: '', confidence: undefined, isLegacyString: true });
    } else if (r && typeof r === 'object') {
      const id = String(r.id ?? '').trim();
      if (id) {
        recalled.push({
          id,
          assistant_quote: String(r.assistant_quote ?? '').trim(),
          confidence: r.confidence === undefined ? 0.85 : r.confidence,
          isLegacyString: false,
        });
      }
    }
  }

  const damped = (hasDamped ? obj.damped : [])
    .filter((d) => d && typeof d === 'object' && String(d.id ?? '').trim())
    .map((d) => ({
      id: String(d.id).trim(),
      reason: String(d.reason ?? '对话达成翻篇/截流共识').trim(),
      user_quote: String(d.user_quote ?? '').trim(),
      assistant_quote: String(d.assistant_quote ?? '').trim(),
      bilateral_consensus: d.bilateral_consensus === true,
      confidence: d.confidence,
    }));

  const superseded = (hasSuperseded ? obj.superseded : [])
    .filter((s) => s && typeof s === 'object' && String(s.id ?? '').trim())
    .map((s) => ({
      id: String(s.id).trim(),
      reason: String(s.reason ?? '已被新事实取代').trim(),
      user_quote: String(s.user_quote ?? '').trim(),
      assistant_quote: String(s.assistant_quote ?? '').trim(),
      confidence: s.confidence,
    }));

  const notes = obj.notes !== undefined ? String(obj.notes ?? '') : '';
  return { recalled, damped, superseded, notes };
}

/**
 * V0.2 加固版默认结构化判定器：
 *   - 按分句粒度对齐支流标签，彻底消除多事件同轮连坐误截流；
 *   - 剔除未完结分句（还没弄完/还欠着/明天补）、提问确认分句与否定声明分句；
 *   - 自动提取真实存在于 userText / assistantText 的逐字分句作为 user_quote / assistant_quote。
 */
export async function defaultFallbackJudge({ userText = '', assistantText = '', recalledItems = [] } = {}) {
  const uClauses = splitClauses(userText);
  const aClauses = splitClauses(assistantText);
  const tokensById = buildTributaryTokens(recalledItems);

  const clauseMentions = (clauseBody, id) => {
    const tokens = tokensById.get(id) ?? [];
    return tokens.some((tk) => tk && clauseBody.includes(tk));
  };

  const clauseMentionsAnyOther = (clauseBody, selfId) => {
    for (const [otherId] of tokensById.entries()) {
      if (otherId === selfId) continue;
      if (clauseMentions(clauseBody, otherId)) return true;
    }
    return false;
  };

  // 先统计本轮用户在哪几条支流上发出了明确截流信号（且无未完结信号）
  const userDampClauseById = new Map();
  for (const item of recalledItems) {
    const t = item.tributary ?? item;
    const id = String(item.id ?? t.id ?? '').trim();
    if (!id) continue;

    const mentionedU = uClauses.filter((c) => clauseMentions(c.body, id));
    const hasUnfinishedU = mentionedU.some((c) => UNFINISHED_CUE.test(c.body));
    if (hasUnfinishedU) continue;

    // 同一句提及标签并含截流词；或者本轮用户只提及了这一个支流且随后紧跟「你咋老是提/有完没完」
    let hitU = mentionedU.find((c) => USER_DAMP_CUE.test(c.body));
    if (!hitU && mentionedU.length > 0) {
      const anyOtherMentionedInU = uClauses.some((c) => clauseMentionsAnyOther(c.body, id));
      if (!anyOtherMentionedInU) {
        hitU = uClauses.find((c) => USER_DAMP_CUE.test(c.body));
      }
    }
    if (hitU) {
      userDampClauseById.set(id, hitU.body);
    }
  }

  const recalled = [];
  const damped = [];

  for (const item of recalledItems) {
    const t = item.tributary ?? item;
    const id = String(item.id ?? t.id ?? '').trim();
    if (!id) continue;

    const mentionedA = aClauses.filter((c) => clauseMentions(c.body, id));
    const hasUnfinishedA = mentionedA.some((c) => UNFINISHED_CUE.test(c.body));

    // 1. 尝试判定截流（必须该支流有用户截流分句 + 助手截流确认分句，且双方均无未完结信号）
    const uQuote = userDampClauseById.get(id);
    if (uQuote && !hasUnfinishedA) {
      let aAck = mentionedA.find((c) => ASSISTANT_DAMP_ACK.test(c.body) && !UNFINISHED_CUE.test(c.body));
      // 若本轮仅有这唯一一条支流发出截流请求，允许助手用「成，划了」「以后我再翻这个」作代词确认
      if (!aAck && userDampClauseById.size === 1) {
        aAck = aClauses.find(
          (c) =>
            ASSISTANT_DAMP_ACK.test(c.body) &&
            !UNFINISHED_CUE.test(c.body) &&
            !clauseMentionsAnyOther(c.body, id),
        );
      }
      if (aAck) {
        damped.push({
          id,
          reason: '用户要求不再翻旧账，助手已答应划篇截流',
          user_quote: uQuote,
          assistant_quote: aAck.body,
          bilateral_consensus: true,
          confidence: 0.92,
        });
        continue;
      }
    }

    // 2. 尝试判定有效唤醒（必须在助手分句中提及，且该分句不是提问、不是否定、不是截流确认）
    const validRecallClause = mentionedA.find(
      (c) =>
        !isQuestionOrNegationClause(c.body, c.punct) &&
        !ASSISTANT_DAMP_ACK.test(c.body) &&
        !UNFINISHED_CUE.test(c.body),
    );

    if (validRecallClause) {
      recalled.push({
        id,
        assistant_quote: validRecallClause.body,
        confidence: 0.88,
      });
    }
  }

  return { recalled, damped, superseded: [], notes: 'fallback-clause-verified' };
}

/**
 * 本地代码逐字证据核验（防合法 ID 幻觉与 Prompt 注入）。
 */
export function verifyDecisionsLocally(decision, {
  userText = '',
  assistantText = '',
  eligibleIds = new Set(),
  eligibleItems,
  includeDampSuggestions = true,
  includeSupersedeSuggestions = true,
  shadowSupersede = false,
} = {}) {
  const uText = String(userText ?? '');
  const aText = String(assistantText ?? '');
  const tokensById = eligibleItems ? buildTributaryTokens(eligibleItems) : null;

  const verifiedDamped = [];
  const verifiedDampedIds = new Set();
  const verifiedSuperseded = [];
  const verifiedSupersededIds = new Set();
  const shadowSuperseded = [];
  const shadowSupersededIds = new Set();
  const verifiedRecalled = [];
  const verifiedRecalledIds = new Set();
  const rejected = [];

  // 1. 核验截流建议
  for (const d of decision.damped ?? []) {
    if (!eligibleIds.has(d.id)) {
      rejected.push({ action: 'damp', id: d.id, reason: 'id_not_in_eligible_candidates', raw: d });
      continue;
    }
    if (d.bilateral_consensus !== true) {
      rejected.push({ action: 'damp', id: d.id, reason: 'bilateral_consensus_not_true', raw: d });
      continue;
    }
    if (!Number.isFinite(d.confidence) || d.confidence < 0.7) {
      rejected.push({ action: 'damp', id: d.id, reason: 'confidence_below_0.7', raw: d });
      continue;
    }
    if (!d.user_quote || d.user_quote.length < 2 || !uText.includes(d.user_quote)) {
      rejected.push({ action: 'damp', id: d.id, reason: 'missing_or_fabricated_user_quote', raw: d });
      continue;
    }
    if (!d.assistant_quote || d.assistant_quote.length < 2 || !aText.includes(d.assistant_quote)) {
      rejected.push({ action: 'damp', id: d.id, reason: 'missing_or_fabricated_assistant_quote', raw: d });
      continue;
    }
    if (UNFINISHED_CUE.test(d.user_quote) || UNFINISHED_CUE.test(d.assistant_quote)) {
      rejected.push({ action: 'damp', id: d.id, reason: 'quote_contains_unfinished_signal', raw: d });
      continue;
    }
    if (!includeDampSuggestions) {
      rejected.push({ action: 'damp', id: d.id, reason: 'auto_damp_disabled', raw: d });
      continue;
    }
    if (!verifiedDampedIds.has(d.id)) {
      verifiedDampedIds.add(d.id);
      verifiedDamped.push(d);
    }
  }

  // 1.5 核验取代建议（证据标准同截流：双方逐字原话 + 置信度门槛；
  // 临时例外措辞直接拦截，一次破例不取代长期偏好）
  for (const s of decision.superseded ?? []) {
    if (!eligibleIds.has(s.id)) {
      rejected.push({ action: 'supersede', id: s.id, reason: 'id_not_in_eligible_candidates', raw: s });
      continue;
    }
    if (verifiedDampedIds.has(s.id)) {
      rejected.push({ action: 'supersede', id: s.id, reason: 'already_damped_in_same_turn', raw: s });
      continue;
    }
    if (!Number.isFinite(s.confidence) || s.confidence < 0.7) {
      rejected.push({ action: 'supersede', id: s.id, reason: 'confidence_below_0.7', raw: s });
      continue;
    }
    if (!s.user_quote || s.user_quote.length < 2 || !uText.includes(s.user_quote)) {
      rejected.push({ action: 'supersede', id: s.id, reason: 'missing_or_fabricated_user_quote', raw: s });
      continue;
    }
    if (!s.assistant_quote || s.assistant_quote.length < 2 || !aText.includes(s.assistant_quote)) {
      rejected.push({ action: 'supersede', id: s.id, reason: 'missing_or_fabricated_assistant_quote', raw: s });
      continue;
    }
    if (isTemporaryExceptionText(s.user_quote) || isTemporaryExceptionText(uText)) {
      rejected.push({ action: 'supersede', id: s.id, reason: 'temporary_exception_not_supersede', raw: s });
      continue;
    }
    if (!includeSupersedeSuggestions) {
      if (shadowSupersede) {
        if (!shadowSupersededIds.has(s.id)) {
          shadowSupersededIds.add(s.id);
          shadowSuperseded.push(s);
        }
      } else {
        rejected.push({ action: 'supersede', id: s.id, reason: 'auto_supersede_disabled', raw: s });
      }
      continue;
    }
    if (!verifiedSupersededIds.has(s.id)) {
      verifiedSupersededIds.add(s.id);
      verifiedSuperseded.push(s);
    }
  }

  // 2. 核验有效唤醒建议
  for (const r of decision.recalled ?? []) {
    if (!eligibleIds.has(r.id)) {
      rejected.push({ action: 'recall', id: r.id, reason: 'id_not_in_eligible_candidates', raw: r });
      continue;
    }
    if (verifiedDampedIds.has(r.id) || verifiedSupersededIds.has(r.id)) {
      rejected.push({ action: 'recall', id: r.id, reason: 'already_damped_in_same_turn', raw: r });
      continue;
    }
    if (!r.assistant_quote || r.assistant_quote.length < 2 || !aText.includes(r.assistant_quote)) {
      rejected.push({ action: 'recall', id: r.id, reason: 'missing_or_fabricated_assistant_quote', raw: r });
      continue;
    }
    if (r.confidence !== undefined && (!Number.isFinite(r.confidence) || r.confidence < 0.5)) {
      rejected.push({ action: 'recall', id: r.id, reason: 'confidence_below_0.5', raw: r });
      continue;
    }
    // 查找该引用在 assistantText 中的尾随标点以精确识别疑问句
    const idx = aText.indexOf(r.assistant_quote);
    const trailingChar = idx >= 0 ? aText.slice(idx + r.assistant_quote.length, idx + r.assistant_quote.length + 1) : '';
    if (isQuestionOrNegationClause(r.assistant_quote, trailingChar)) {
      rejected.push({ action: 'recall', id: r.id, reason: 'assistant_quote_is_question_or_negation', raw: r });
      continue;
    }
    if (tokensById) {
      const target = eligibleItems.find((item) => (item.id ?? item.tributary?.id) === r.id);
      const record = target?.tributary ?? target;
      const original = String(record?.quote ?? '').trim();
      const matchesTag = (tokensById.get(r.id) ?? []).some((tag) => tag.length >= 2 && r.assistant_quote.includes(tag));
      const matchesEvidence = original.length >= 4 && (r.assistant_quote.includes(original) ||
        (r.assistant_quote.length >= 4 && original.includes(r.assistant_quote)));
      if (!matchesTag && !matchesEvidence) {
        rejected.push({ action: 'recall', id: r.id, reason: 'assistant_quote_not_tied_to_tributary', raw: r });
        continue;
      }
    }
    if (!verifiedRecalledIds.has(r.id)) {
      verifiedRecalledIds.add(r.id);
      verifiedRecalled.push(r);
    }
  }

  return { verifiedDamped, verifiedRecalled, verifiedSuperseded, shadowSuperseded, rejected };
}

async function invokeJudge(judgeFn, payload) {
  const src = Function.prototype.toString.call(judgeFn);
  const usesObjectDestructuring = /^\s*(?:async\s*)?(?:function\b[^(]*)?\(\s*\{/.test(src);
  if (!usesObjectDestructuring && judgeFn.length >= 2) {
    return judgeFn(payload.userText, payload.assistantText, payload.recalledItems, payload);
  }
  return judgeFn(payload);
}

/**
 * 异步后置判定主入口。
 */
export async function judgeRiverTurn({
  conversation,
  userText = '',
  assistantText = '',
  recalledItems = [],
  nowMs = Date.now(),
  root,
  env = process.env,
  llmJudge = defaultFallbackJudge,
  dryRun = false,
  allowAutoDamp = false,
  allowAutoSupersede = false,
  shadowSupersede = false,
  turnKey = '',
  deletionIndex = null,
  deletionRoot,
} = {}) {
  const eligibleItems = (Array.isArray(recalledItems) ? recalledItems : []).filter(
    (x) => x && x.eligibleForEffectiveRecall === true && String(x.id ?? x.tributary?.id ?? '').trim(),
  );

  if (!eligibleItems.length) {
    return {
      ok: true,
      dryRun: Boolean(dryRun),
      degraded: false,
      damped: [],
      recalled: [],
      superseded: [],
      wouldDamp: [],
      wouldRecall: [],
      wouldSupersede: [],
      rejected: [],
      promoteCandidates: [],
      notes: '无符合有效唤醒资格的候选支流',
    };
  }

  const eligibleMap = new Map();
  for (const x of eligibleItems) {
    const id = String(x.id ?? x.tributary?.id ?? '').trim();
    eligibleMap.set(id, x.tributary ?? x);
  }
  const eligibleIds = new Set(eligibleMap.keys());
  const prompt = buildJudgePrompt({ userText, assistantText, eligibleItems });

  let decision;
  try {
    const judgeFn = typeof llmJudge === 'function' ? llmJudge : defaultFallbackJudge;
    const raw = await invokeJudge(judgeFn, {
      conversation,
      userText,
      assistantText,
      recalledItems: eligibleItems,
      eligibleItems,
      prompt,
    });
    decision = parseJudgeOutput(raw);
  } catch (err) {
    // Fail-safe：静默降级，绝不污染账本、不向外抛未捕获异常
    return {
      ok: false,
      dryRun: Boolean(dryRun),
      degraded: true,
      error: String(err?.message ?? err),
      damped: [],
      recalled: [],
      superseded: [],
      wouldDamp: [],
      wouldRecall: [],
      wouldSupersede: [],
      rejected: [],
      promoteCandidates: [],
      notes: '',
    };
  }

  const {
    verifiedDamped,
    verifiedRecalled,
    verifiedSuperseded,
    shadowSuperseded,
    rejected,
  } = verifyDecisionsLocally(decision, {
    userText,
    assistantText,
    eligibleIds,
    eligibleItems,
    includeDampSuggestions: Boolean(dryRun) || allowAutoDamp === true,
    includeSupersedeSuggestions: Boolean(dryRun) || allowAutoSupersede === true,
    shadowSupersede: !dryRun && allowAutoSupersede !== true && shadowSupersede === true,
  });

  const buildWouldSupersedeRows = (items) => items.map((s) => {
    const prev = eligibleMap.get(s.id) ?? { id: s.id };
    return {
      ...prev,
      valid_to: nowMs,
      superseded_by: turnKey ? `judge:${turnKey}` : 'judge',
      supersede_reason: s.reason,
      updated_at: nowMs,
    };
  });

  // 只读审计模式（dryRun: true）：不写磁盘，仅模拟计算 wouldDamp / wouldRecall / promoteCandidates
  if (dryRun) {
    const wouldDamp = verifiedDamped.map((d) => {
      const prev = eligibleMap.get(d.id) ?? { id: d.id };
      return {
        ...prev,
        flow_state: 'damped',
        state_reason: d.reason,
        updated_at: nowMs,
      };
    });

    const wouldSupersede = buildWouldSupersedeRows(verifiedSuperseded);

    const wouldRecall = [];
    const promoteCandidates = [];
    for (const r of verifiedRecalled) {
      const prev = eligibleMap.get(r.id) ?? { id: r.id, flow_state: 'active', recall_count: 0 };
      const sim = {
        ...prev,
        last_recalled_at: nowMs,
        recall_count: (prev.recall_count ?? 0) + 1,
        updated_at: nowMs,
      };
      wouldRecall.push(sim);
      const promo = checkPromoteCandidate(sim);
      if (promo.eligible) {
        promoteCandidates.push({
          ...sim,
          promote_reason: promo.reason,
        });
      }
    }

    return {
      ok: true,
      dryRun: true,
      degraded: false,
      damped: [],
      recalled: [],
      superseded: [],
      wouldDamp,
      wouldRecall,
      wouldSupersede,
      rejected,
      promoteCandidates,
      notes: decision.notes,
    };
  }

  // 落盘前二次核对删除账本（fail-closed），收窄主回复与后置判定期间的并发硬删窗口
  let activeDeletionIndex = deletionIndex;
  if (!activeDeletionIndex) {
    try {
      activeDeletionIndex = await loadDeletionIndex({ root: deletionRoot ?? root, readOnly: true });
    } catch (err) {
      return {
        ok: false,
        dryRun: false,
        degraded: true,
        error: String(err?.code || err?.message || 'DELETION_LEDGER_ERROR'),
        damped: [],
        recalled: [],
        superseded: [],
        wouldDamp: [],
        wouldRecall: [],
        wouldSupersede: [],
        rejected,
        promoteCandidates: [],
        notes: decision.notes,
      };
    }
  }

  const isTargetDeletedInLedger = (id) => {
    if (!activeDeletionIndex || !activeDeletionIndex.count) return false;
    const snap = eligibleMap.get(id);
    const conv = String(snap?.conversation ?? conversation ?? '').trim();
    if (!conv) return false;
    return isDeleted(activeDeletionIndex, { conversation: conv, target_type: 'tributary', target_id: id })
      || Boolean(snap && isTributaryDeleted(activeDeletionIndex, snap, { conversation: conv }));
  };

  const finalRejected = [...rejected];
  const filterLive = (items, action) => items.filter((item) => {
    if (isTargetDeletedInLedger(item.id)) {
      finalRejected.push({ action, id: item.id, reason: 'deleted_in_ledger', raw: item });
      return false;
    }
    return true;
  });

  const dampedToApply = filterLive(verifiedDamped, 'damp');
  const recalledToApply = filterLive(verifiedRecalled, 'recall');
  const supersededToApply = filterLive(verifiedSuperseded, 'supersede');
  const shadowSupersededLive = filterLive(shadowSuperseded, 'supersede');
  const shadowWouldSupersede = buildWouldSupersedeRows(shadowSupersededLive);

  if (dampedToApply.length === 0 && recalledToApply.length === 0 && supersededToApply.length === 0) {
    return {
      ok: true,
      dryRun: false,
      idempotentSkipped: false,
      degraded: false,
      damped: [],
      recalled: [],
      superseded: [],
      wouldDamp: [],
      wouldRecall: [],
      wouldSupersede: shadowWouldSupersede,
      rejected: finalRejected,
      promoteCandidates: [],
      notes: decision.notes,
    };
  }

  const store = createRiverStore({ root, immuneLimits: resolveImmuneLimits(env) });
  try {
    const batchRes = await store.applyTurnDecisions({
      damped: dampedToApply,
      recalled: recalledToApply,
      superseded: supersededToApply,
      nowMs,
      turnKey,
      conversation,
    });

    const promoteCandidates = [];
    for (const updated of batchRes.recalled) {
      const promo = checkPromoteCandidate(updated);
      if (promo.eligible) {
        promoteCandidates.push({
          ...updated,
          promote_reason: promo.reason,
        });
      }
    }

    return {
      ok: true,
      dryRun: false,
      idempotentSkipped: Boolean(batchRes.idempotentSkipped),
      degraded: false,
      damped: batchRes.damped,
      recalled: batchRes.recalled,
      superseded: batchRes.superseded,
      wouldDamp: batchRes.damped,
      wouldRecall: batchRes.recalled,
      wouldSupersede: batchRes.superseded.length > 0 ? batchRes.superseded : shadowWouldSupersede,
      rejected: finalRejected,
      promoteCandidates,
      notes: decision.notes,
    };
  } catch (err) {
    return {
      ok: false,
      dryRun: false,
      degraded: true,
      error: String(err?.message ?? err),
      damped: [],
      recalled: [],
      superseded: [],
      wouldDamp: [],
      wouldRecall: [],
      wouldSupersede: [],
      rejected: finalRejected,
      promoteCandidates: [],
      notes: decision.notes,
    };
  }
}

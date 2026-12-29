/**
 * 记忆长河 · 新支流自动沉淀管线 (river-ingest.mjs)
 *
 * 职责与护栏：
 *   1. 从指定日期的对话流水中，分片提炼真正值得长期记住的新支流（默认每天最多 3 条）。
 *   2. 从环境变量读取 OpenAI 兼容 LLM 配置（RIVER_LLM_BASE_URL / RIVER_LLM_MODEL / RIVER_LLM_API_KEY），不挂载 tools，25 秒超时熔断。
 *   3. 本地硬核验：
 *      - `quote` 必须能在当天真实对话原文中核验命中（防编造原话）；
 *      - `importance >= 3` 且 `emotion_peak >= 0.45` 且 `summary` >= 10 字；
 *      - 与现有 `river-state.jsonl` 中的支流做 来源 ID 与摘要去重，绝不重复建已有支流。
 *   4. 按会话和日期复核配额、去重和处理进度。提交后按需刷新向量。
 */
import { createHash } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeAtomicText } from './lib/atomic-text.mjs';

import { createRiverStore, enqueueWrite, validRiverFollowUp } from './river-store.mjs';
import { isTributaryExpired } from './river-recall.mjs';
import { getRiverSupersedeConfig, resolveProductionRiverRoot } from './river-bridge.mjs';
import { refreshRiverVectorCache } from './river-semantic.mjs';
import { resolveRiverLlmConfig } from './river-judge-llm.mjs';
import { isMessageDeleted, isTributaryDeleted, loadDeletionIndex } from './river-deletions.mjs';
import { buildSupersedeUpdates, isTemporaryExceptionText, normalizeRiverFactKey, normalizeSupersedeIds } from './river-policy.mjs';

function resolveDefaultDataDir(env = process.env) {
  return env?.RIVER_DATA_DIR || join(process.cwd(), 'data');
}
const MAX_TRANSCRIPT_CHARS = 16000;
const TRANSCRIPT_OVERLAP_CHARS = 256;

function formatLocalIso(ms) {
  const d = new Date(Number(ms) || Date.now());
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}+08:00`;
}

function normalizeForQuoteMatch(text) {
  return String(text ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[“”"'‘’`]/g, '')
    .trim();
}

function safeUtf16Boundary(text, index) {
  const previousUnit = text.charCodeAt(index - 1);
  const nextUnit = text.charCodeAt(index);
  return previousUnit >= 0xD800 && previousUnit <= 0xDBFF && nextUnit >= 0xDC00 && nextUnit <= 0xDFFF
    ? index - 1 : index;
}

function* transcriptWindows(transcript) {
  let start = 0;
  while (start < transcript.length) {
    const end = safeUtf16Boundary(transcript, Math.min(start + MAX_TRANSCRIPT_CHARS, transcript.length));
    yield { start, end, text: transcript.slice(start, end) };
    if (end === transcript.length) return;
    // A non-final window is at least MAX_TRANSCRIPT_CHARS - 1 units long.
    start = safeUtf16Boundary(transcript, end - TRANSCRIPT_OVERLAP_CHARS);
  }
}

function quoteOffsets(text) {
  return Array.from(text.matchAll(/[^\s\u3000“”"'‘’`]/g), (match) => match.index);
}

function buildTranscript(messages) {
  let nextStart = 0;
  const rows = messages.map((message) => {
    const time = message.at ? formatLocalIso(message.at).slice(11, 16) : '--:--';
    const prefix = '[' + time + '] ' + message.speaker + '：';
    const body = message.text.replace(/\s+/g, ' ');
    const bodyStart = nextStart + prefix.length;
    const bodyEnd = bodyStart + body.length;
    nextStart = bodyEnd + 1;
    return {
      ...message, prefix, body, bodyStart, bodyEnd,
      normalizedText: normalizeForQuoteMatch(message.text),
      originalOffsets: quoteOffsets(message.rawText),
      renderedOffsets: quoteOffsets(body),
    };
  });
  const transcript = rows.map((row) => row.prefix + row.body).join('\n');
  return { rows, transcript };
}

function findQuoteAnchor(message, normalizedQuote, window) {
  let index = message.normalizedText.indexOf(normalizedQuote);
  while (index !== -1) {
    const lastIndex = index + normalizedQuote.length - 1;
    const renderedStart = message.bodyStart + message.renderedOffsets[index];
    const renderedEnd = message.bodyStart + message.renderedOffsets[lastIndex] + 1;
    if (renderedEnd > window.end) return null;
    const start = message.originalOffsets[index];
    const end = message.originalOffsets[lastIndex] + 1;
    if (renderedStart >= window.start
        && safeUtf16Boundary(message.rawText, start) === start
        && safeUtf16Boundary(message.rawText, end) === end) {
      return { message, start, end };
    }
    index = message.normalizedText.indexOf(normalizedQuote, index + 1);
  }
  return null;
}

function sharesSource(row, message) {
  return row.source_message_key ? row.source_message_key === message.key : row.source_message_id === message.id;
}

function quotesOverlapInMessage(message, storedQuote, candidateQuote) {
  if (!storedQuote) return false;
  if (storedQuote.includes(candidateQuote) || candidateQuote.includes(storedQuote)) return true;

  // Compare source spans, including repeated occurrences of either quote.
  let start = message.indexOf(storedQuote);
  while (start !== -1) {
    const earliestOverlap = Math.max(0, start - candidateQuote.length + 1);
    const candidateStart = message.indexOf(candidateQuote, earliestOverlap);
    if (candidateStart !== -1 && candidateStart < start + storedQuote.length) return true;
    start = message.indexOf(storedQuote, start + 1);
  }
  return false;
}

function digest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function summaryBigrams(text) {
  const clean = String(text ?? '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '').toLowerCase();
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2));
  return set;
}

function jaccardBigrams(a, b) {
  const sa = summaryBigrams(a);
  const sb = summaryBigrams(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

async function readIngestState(filePath) {
  try {
    const parsed = JSON.parse(await readFile(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid river ingest state');
    }
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function isUpToDate(progress, messages, minNewMessages, force, turnKey) {
  if (turnKey && progress?.applied_turn_keys?.includes(turnKey)) return true;
  if (!progress || force) return false;
  if (!Array.isArray(progress.processed_messages)) {
    return messages.length - Number(progress.processedCount || 0) < minNewMessages;
  }
  const processed = new Set(progress.processed_messages.map((entry) => JSON.stringify(entry)));
  return messages.filter((message) => !processed.has(JSON.stringify(message.version))).length < minNewMessages;
}

function mergeProgress(previous, messages, { conversation, date, nowMs, addedIds, turnKey }) {
  const priorVersions = Array.isArray(previous?.processed_messages) ? previous.processed_messages : [];
  const versions = new Map(priorVersions.map((pair) => [JSON.stringify(pair), pair]));
  for (const { version } of messages) versions.set(JSON.stringify(version), version);
  const newest = messages.at(-1);
  const previousAt = Number(previous?.lastAt) || 0;
  const previousId = String(previous?.last_processed_msg_id ?? '');
  const advance = newest && (!previousId || newest.at > previousAt || (newest.at === previousAt && newest.id > previousId));
  return {
    conversation,
    date,
    processedCount: Math.max(Number(previous?.processedCount) || 0, new Set([...versions.values()].map(([key]) => key)).size),
    processed_messages: [...versions.values()],
    ...(turnKey || previous?.applied_turn_keys ? {
      applied_turn_keys: [...new Set([...(previous?.applied_turn_keys ?? []), ...(turnKey ? [turnKey] : [])])],
    } : {}),
    lastAt: advance ? newest.at : previousAt,
    last_processed_msg_id: advance ? newest.id : previousId || null,
    updatedAt: Math.max(Number(previous?.updatedAt) || 0, nowMs),
    lastAddedIds: addedIds.length ? addedIds : (previous?.lastAddedIds ?? []),
  };
}

function isCurrentTributary(row, conversation, nowMs) {
  return row.conversation === conversation && row.flow_state === 'active' && !row.superseded_by && !isTributaryExpired(row, nowMs);
}

function countsTowardDailyQuota(row, conversation, date, prefix) {
  if (row.conversation !== conversation) return false;
  if (row.ingest_date) return row.ingest_date === date;
  return String(row.id).startsWith(prefix) && (row.state_reason === 'daily_ingest' ||
    (Array.isArray(row.state_history) && row.state_history.some((event) => event?.operator === 'river-ingest')));
}

const EXTRACT_SYSTEM_PROMPT = [
  '你是「记忆长河」每日新支流提炼器。你的职责是从【当天对话片段】中，极其克制地挑选真正值得在未来几天甚至几个月被想起来的事件，凝练为 0 到 3 条新的「支流（tributary）」。',
  '',
  '【宁缺毋滥原则】',
  '1. 普通寒暄、日常闲聊、纯技术排错/写代码过程、一时琐事，一律不要建支流！如果当天没有真正值得铭记的新事件、新约定、强烈情绪瞬间或关系进展，请直接返回 `{"tributaries": []}`。',
  '2. 严禁重复已有支流：参考【已有支流清单】，如果某件事已经在已有支流里（哪怕今天又顺嘴提了一句），绝对不要新建重复支流。例外：已有事实被明确改变或纠正时，要新建新版支流，并在 supersedes 里填旧支流 id，让旧版失效。',
  '3. 当前片段最多输出 3 条。',
  '',
  '【输出协议硬约束】',
  '只允许输出一个严格合法的 JSON 对象，禁止输出任何 Markdown 代码块或解释：',
  '{',
  '  "tributaries": [',
  '    {',
  '      "tags": ["2到4个简短中文关键词标签"],',
  '      "summary": "一句完整、客观、带日期或脉络的中文摘要（20~120字），写清楚发生了什么、谁说了什么、结果如何",',
  '      "quote": "逐字摘自【当天对话片段】中某一条发言的连续原话片段（10~80字，一字不差，绝不改写拼接）",',
  '      "emotion_peak": 0.78,',
  '      "importance": 4,',
  '      "supersedes": []',
  '    }',
  '  ]',
  '}',
  '',
  '【字段标准】',
  '- `supersedes`：可选，默认省略或空数组。仅当这条新记忆是已有支流的长期变更或纠错（偏好改了、事实说错了、约定改期作废旧版）时，填被取代的已有支流 id（只能从【已有支流清单】里选）；被填的旧支流会被标记失效、不再召回。临时例外（「今天破例」「就这一次」）绝不能填 supersedes——一次破例不取代长期偏好。拿不准就不要填。',
  '- `follows_event_id`：可选，默认省略。仅当这条新记忆是【已有支流清单】中某件事的明确后续进展/结果（如已和解、已解决、已完成、已取消、已改期等，且原话有明确肯定依据）时，填对应的已有支流 id；不取代原事件。拿不准就不要填。',
  '- `emotion_peak`：0.45 ~ 1.0，衡量这一刻的情绪张力（0.5 温和触动，0.75 明显开心/委屈/认真，0.9+ 强烈心动/争执/深刻约定）。',
  '- `importance`：3 ~ 5 的整数（3 值得留档的小约定/趣事，4 重要经历或态度表白，5 里程碑级关系节点）。低于 3 的不要输出。',
  '- `quote` 必须一字不差摘自原文，用于事后本地核验；编造或改写会导致该条被直接丢弃。',
].join('\n');

function validateTributaries(candidates) {
  if (!Array.isArray(candidates)) {
    throw new Error('Invalid River extraction schema: expected a tributaries array');
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)
        || typeof candidate.summary !== 'string' || typeof candidate.quote !== 'string'
        || !Array.isArray(candidate.tags) || !candidate.tags.every((tag) => typeof tag === 'string')
        || (candidate.supersedes !== undefined
          && (!Array.isArray(candidate.supersedes)
            || !candidate.supersedes.every((id) => typeof id === 'string')))
        || (candidate.fact_key !== undefined && typeof candidate.fact_key !== 'string')
        || (candidate.follows_event_id !== undefined && candidate.follows_event_id !== null && typeof candidate.follows_event_id !== 'string')
        || !Number.isInteger(candidate.importance) || !Number.isFinite(candidate.emotion_peak)) {
      throw new Error('Invalid River extraction schema: malformed tributary');
    }
  }
  return candidates;
}

// A summary can state several results. Each needs affirmative evidence in
// the quoted span. Personal relief alone never establishes reconciliation.
const OUTCOMES = {
  mutual: /和解了|已和解|达成和解|和好了|重归于好/,
  closure: /解开了误会|翻篇了|已翻篇|就此翻篇|说开了/,
  relief: /释怀了|已释怀|放下了|没再计较|消气了|没生气了|不生气了/,
  assent: /同意了|接受了|达成一致|谈妥了|商量好了/,
  withdrawal: /不再反对|不反对了/,
  cancellation: /取消了|决定取消|作罢了/,
  retraction: /撤回了|收回了/,
  changed: /改口了|改变了主意|改主意了|改变主意了/,
  revision: /改成了|改为|决定改|改到/,
  fulfilled: /兑现了|履行了/,
  forgiven: /原谅了/,
  completed: /完成了/,
  resolved: /解决了/,
};

function uncertainProgress(clause, lead, tail) {
  const rest = clause.replace(/不再反对|不反对了|没生气了|不生气了|没再计较|不跟你计较/gu, '');
  if (/[没未不无否吗？?]|吧[。！!，,；;]*$|才怪|哪有|何曾|怎么可能|可能|打算|准备|计划|希望|仍然|依然|早就/u.test(rest)) return true;
  // Negation/reporting can precede the selected quote. An unrelated later
  // question is not a question about the outcome.
  if (/如果|假如|要是|假设|是否|能否|据说|复述|重复|重申|以为|再说一遍|反话|听说|[“”「」『』"‘’]|(?:没|未|不|别).{0,6}(?:说|认为|表示|承认|觉得|当成|代表|意味)/u.test(lead + clause)) return true;
  const next = tail.trimStart().split(/[，,。！？!?；;\n]/u, 1)[0];
  if (/才怪|个鬼|才不是|开个?玩笑|骗你的|说反了|这话我没说|想得美|不是真的|当我没说|反话|^[”」』"]/u.test(next)) return true;
  return /(?:并不|还?没|尚未|根本不|仍未).{0,6}(?:和解|和好|同意|接受|解决|原谅|翻篇|释怀|改口|放下|完成|取消|谈妥|说开)/u.test(next);
}

function progressClaims(text, [start, end] = [0, text.length]) {
  const claims = [];
  for (const sentence of text.matchAll(/[^。！？!?；;\n]+[。！？!?；;]*/gu)) {
    const body = sentence[0];
    if (sentence.index + body.length <= start || sentence.index >= end) continue;
    for (const part of body.matchAll(/[^，,]+[，,]*/gu)) {
      const offset = sentence.index + part.index;
      const clause = part[0];
      if (offset + clause.length <= start || offset >= end) continue;
      for (const [kind, pattern] of Object.entries(OUTCOMES)) {
        const match = pattern.exec(clause);
        if (!match) continue;
        const at = offset + match.index;
        if (at < start || at + match[0].length > end) continue;
        if (uncertainProgress(clause, body.slice(0, part.index), text.slice(offset + clause.length))) return [];
        claims.push({ kind, sentence: body, clause });
      }
    }
  }
  return claims;
}

// Match independent details anywhere in the event description, not the
// wording immediately next to the tag. Remove generic boilerplate and the tag itself.
function eventDetails(text, tag) {
  const parts = text.split(tag).flatMap((s) => s.split(/双方|这件事|那件事|进行了|关于|讨论|争执|安排|[^\p{L}\p{N}]+/u));
  return new Set(parts.flatMap((part) => [...summaryBigrams(part)]));
}

/**
 * 核验候选新支流是否构成对已有事件 parent 的已确证后续结果（逐分句肯定依据 + 唯一事件锚定）。
 */
export function verifyFollowUpProgress(parent, row, nowMs, message, peers = []) {
  if (!validRiverFollowUp(parent, row, nowMs) || typeof parent.quote !== 'string' || !parent.quote.trim()
      || typeof parent.summary !== 'string' || !Array.isArray(parent.tags) || String(row.summary ?? '').length > 116) {
    return false;
  }
  const old = parent.quote + '\n' + parent.summary;
  if (normalizeForQuoteMatch(old).includes(normalizeForQuoteMatch(row.quote))
      || jaccardBigrams(parent.summary, row.summary) === 1) {
    return false;
  }

  const source = String(message?.rawText ?? message?.text ?? '');
  const span = Array.isArray(row.offset) && row.offset.length === 2 ? row.offset : [0, source.length];
  const evidence = progressClaims(source, span);
  const claims = progressClaims(row.summary);
  if (!claims.length || !evidence.length) return false;
  const supported = new Set(evidence.map((c) => c.kind));
  if (claims.some((c) => !supported.has(c.kind))) return false;
  const jointRelief = (c) => c.kind === 'relief' && /双方|我们|咱俩|我俩|咱们/u.test(c.clause);
  if (claims.some(jointRelief) && !evidence.some(jointRelief)) return false;
  if (evidence.some((c) => /(?:我跟|我和|我与)(?!你|您).{1,8}(?:和解|和好|说开|谈妥)/u.test(c.clause))) return false;
  const prior = new Set(progressClaims(old).map((c) => c.kind));
  if (prior.has('mutual')) prior.add('closure');
  if (claims.every((c) => prior.has(c.kind))) return false;

  const predecessors = new Set((Array.isArray(peers) ? peers : []).map((p) => p?.follows_event_id).filter(Boolean));
  if (predecessors.has(parent.id)) return false;
  return (Array.isArray(row.tags) ? row.tags : []).some((tag) => {
    if (tag.length < 2 || !parent.tags.includes(tag) || !parent.summary.includes(tag)) return false;
    if ((Array.isArray(peers) ? peers : []).some((p) => p.id !== parent.id && !predecessors.has(p.id)
        && p.tags?.includes(tag) && p.summary?.includes(tag))) return false;
    const competing = /另[一个件次边]|其他|下周|下次|换个话题|朋友的|与.+无关/u;
    if ([...claims, ...evidence].some((c) => competing.test(c.sentence))) return false;
    if (source.includes(tag) && evidence.some((c) => !c.sentence.includes(tag))) return false;
    const details = eventDetails(parent.summary, tag);
    const matches = (sentence) => sentence.includes(tag)
      && [...eventDetails(sentence, tag)].filter((term) => details.has(term)).length >= 2;
    // A two-character tag alone is too broad for an implicit reference.
    return claims.every((c) => matches(c.sentence))
      && (tag.length >= 3 || evidence.some((c) => matches(c.sentence)));
  });
}

export function createLlmRiverExtractor({
  apiKey,
  baseUrl,
  model,
  env = process.env,
  timeoutMs = 25_000,
  fetchImpl = globalThis.fetch,
} = {}) {
  return async function extractTributaries({ date, transcript, existingBrief }) {
    const cfg = resolveRiverLlmConfig({ apiKey, baseUrl, model, env });
    const userPrompt = [
      `日期：${date}`,
      '',
      '【已有支流清单（禁止重复提炼）】',
      existingBrief || '（暂无）',
      '',
      '【当天对话片段】',
      transcript,
    ].join('\n');

    const payload = {
      model: cfg.model,
      temperature: 0.2,
      max_tokens: 1400,
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    };

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetchImpl(cfg.baseUrl, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const json = await resp.json();
      const choice = Array.isArray(json?.choices) ? json.choices[0] : null;
      if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') {
        throw new Error('Incomplete River extraction response: expected finish_reason "stop" and text content');
      }
      let parsed;
      try {
        parsed = JSON.parse(choice.message.content);
      } catch {
        throw new Error('Invalid JSON in River extraction response');
      }
      return validateTributaries(parsed?.tributaries);
    } finally {
      clearTimeout(timer);
    }
  };
}

function normalizeMessages(items, env = process.env) {
  const assistantLabel = env?.RIVER_ASSISTANT_NAME || 'Assistant';
  const userLabel = env?.RIVER_USER_NAME || 'User';
  const byKey = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const row = item?.row ?? item;
    const rawText = String(row?.text ?? '');
    const text = rawText.trim();
    if (!text) continue;
    const at = Number.isFinite(Number(row?.at)) ? Number(row.at) : (Date.parse(row?.at || '') || 0);
    const speaker = row?.self === true || row?.direction === 'out' || row?.role === 'assistant' ? assistantLabel : userLabel;
    const stableAt = Number.isFinite(at) && at > 0 ? at : 0;
    const id = String(row?.id ?? '').trim() || digest([stableAt, speaker, text]).slice(0, 24);
    const key = JSON.stringify([speaker, id]);
    byKey.set(key, { id, key, speaker, text, rawText, at: stableAt, version: [key, digest([stableAt, text])] });
  }
  return [...byKey.values()].sort((a, b) => a.at - b.at || (a.id > b.id) - (a.id < b.id));
}

/**
 * 对单日对话执行一次幂等的新支流沉淀。
 */
export async function ingestRiverDay({
  conversation,
  date,
  items,
  root,
  dataDir,
  extractor = null,
  minMessages = 8,
  minNewMessages = 12,
  maxPerDay = 3,
  refreshVectors = true,
  nowMs = Date.now(),
  force = false,
  turnKey = '',
  deletionIndex = null,
  deletionRoot,
  supersedeMode,
  env = process.env,
  modeFile,
} = {}) {
  const resolvedDataDir = dataDir ?? resolveDefaultDataDir(env);
  conversation = String(conversation ?? '').trim();
  date = String(date ?? '').trim();
  if (!conversation || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('ingestRiverDay requires a conversation and YYYY-MM-DD date');
  }
  // ingest 自动取代三档：显式参数 > river-mode.json.supersede >
  // RIVER_SUPERSEDE > 默认 shadow（误填误杀风险未测量前只旁观审计）。
  const resolvedSupersedeMode = supersedeMode === undefined
    ? getRiverSupersedeConfig({ dataDir: resolvedDataDir, modeFile, env }).supersedeMode
    : String(supersedeMode).trim().toLowerCase();
  if (!['off', 'shadow', 'active'].includes(resolvedSupersedeMode)) {
    throw new RangeError("supersedeMode must be 'off', 'shadow' or 'active'");
  }
  const dayLimit = Number(maxPerDay);
  if (!Number.isSafeInteger(dayLimit) || dayLimit < 0) throw new RangeError('maxPerDay must be a non-negative integer');
  const messages = normalizeMessages(items, env);
  const receiptKey = String(turnKey ?? '').trim() || (force ? '' : digest(messages.map((message) => message.version)));
  if (messages.length < minMessages) {
    return { ok: true, skipped: 'too_few_messages', count: messages.length, added: 0, ids: [] };
  }

  const rRoot = resolve(resolveProductionRiverRoot({ root, dataDir: resolvedDataDir, env }));
  const activeDeletionIndex = deletionIndex ?? await loadDeletionIndex({ root: deletionRoot ?? rRoot, readOnly: true });
  const activeMessages = activeDeletionIndex?.count
    ? messages.filter((msg) => !isMessageDeleted(activeDeletionIndex, { conversation, messageId: msg.id, sourceKey: msg.key }))
    : messages;
  const ingestStatePath = join(rRoot, 'ingest-state.json');
  const stateKey = `${conversation}::${date}`;
  const readProgress = async () => (await readIngestState(ingestStatePath))[stateKey];
  const upToDate = { ok: true, skipped: 'up_to_date', count: messages.length, added: 0, ids: [] };
  if (isUpToDate(await readProgress(), messages, minNewMessages, force, receiptKey)) return upToDate;

  const store = createRiverStore({ root: rRoot });
  const existing = await store.listAllTributaries();

  const { rows: renderedMessages, transcript } = buildTranscript(activeMessages);

  const existingBrief = existing
    .filter((row) => isCurrentTributary(row, conversation, nowMs))
    .slice(-40)
    .map((t) => `- ${t.id} (${t.flow_state}) [${(t.tags || []).join('/')}] ${String(t.summary || '').slice(0, 90)}`)
    .join('\n');

  const runExtract = extractor || createLlmRiverExtractor();
  const candidates = [];
  if (activeMessages.length > 0) {
    for (const window of transcriptWindows(transcript)) {
      const extracted = await runExtract({ date, conversation, transcript: window.text, existingBrief });
      const windowCandidates = extractor ? validateTributaries(extracted) : extracted;
      const windowMessages = renderedMessages.filter((message) => message.bodyStart < window.end && message.bodyEnd > window.start);
      for (const candidate of windowCandidates) {
        const quote = candidate.quote.trim();
        const normalizedQuote = normalizeForQuoteMatch(quote);
        const anchors = normalizedQuote.length >= 4 && quote.length <= 180
          ? windowMessages.map((message) => findQuoteAnchor(message, normalizedQuote, window)).filter(Boolean)
          : [];
        candidates.push({ candidate, quote, normalizedQuote, anchors });
      }
    }
  }

  const slotLock = join(rRoot, 'ingest-commit', encodeURIComponent(stateKey));
  const commit = await enqueueWrite(slotLock, async () => {
    if (isUpToDate(await readProgress(), messages, minNewMessages, force, receiptKey)) return null;
    const latestDeletionIndex = deletionIndex ?? await loadDeletionIndex({ root: deletionRoot ?? rRoot, readOnly: true });
    const prefix = 'trib-' + date.replaceAll('-', '') + '-';
    const { result: planResult } = await store.writeTributaries((latest) => {
      const conversationRows = latest.filter((row) => row.conversation === conversation);
      const existingIds = new Set(latest.map((row) => row.id));
      if (receiptKey && latest.some((row) => row.conversation === conversation && row.ingest_date === date &&
        row.ingest_turn_key === receiptKey)) {
        return { result: { rejected: [], addedIds: [], supersededIds: [], supersedeBlockedIds: [], shadowSupersededIds: [], supersedeAuditRows: [] } };
      }
      const count = latest.filter((row) => countsTowardDailyQuota(row, conversation, date, prefix)).length;
      const remaining = Math.max(0, dayLimit - count);
      const entries = [];
      const rejected = [];
      const addedIdsInPlan = [];
      const supersededIds = [];
      const supersedeBlockedIds = [];
      const shadowSupersededIds = [];
      const supersedeAuditRows = [];

      for (const { candidate: cand, quote, normalizedQuote, anchors } of candidates) {
        if (addedIdsInPlan.length >= remaining) break;
        const summary = cand.summary.trim().slice(0, 260);
        const tags = cand.tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 6);
        const { importance, emotion_peak: emotionPeak } = cand;

        if (summary.length < 10) { rejected.push({ reason: 'short_summary', summary }); continue; }
        if (!tags.length) { rejected.push({ reason: 'missing_tags', summary }); continue; }
        if (importance < 3 || importance > 5) { rejected.push({ reason: 'low_importance', summary }); continue; }
        if (emotionPeak < 0.45 || emotionPeak > 1) { rejected.push({ reason: 'low_emotion', summary }); continue; }

        if (normalizedQuote.length < 4) { rejected.push({ reason: 'short_quote', summary }); continue; }
        if (quote.length > 180) { rejected.push({ reason: 'long_quote', summary }); continue; }
        if (!anchors.length) { rejected.push({ reason: 'quote_not_found', summary, quote }); continue; }
        const { message: matchedMsg, start, end } = anchors[0];

        // 取代目标：extractor 在 supersedes 里指明的已有支流 id，或与候选
        // fact_key 相同的现行支流。只认本会话当前有效条目；指错/已失效的
        // id 静默忽略（不因此丢弃候选本身）。临时例外措辞触发硬护栏：
        // 照常记新条目，但不取代任何旧条目。
        // off 档完全不处理取代（supersedes 与 fact_key 两条通道都关）；
        // shadow 档照常计算目标但只写审计、不失效旧条目；
        // active 档才真正标记。临时例外在任何档位都不取代。
        const requestedSupersedeIds = new Set(normalizeSupersedeIds(cand.supersedes));
        const candidateFactKey = cand.fact_key ? normalizeRiverFactKey(cand.fact_key) : '';
        const supersedeTargetRows = resolvedSupersedeMode === 'off' ? [] : conversationRows
          .filter((row) => isCurrentTributary(row, conversation, nowMs))
          .map((row) => ({
            row,
            via: [
              ...(requestedSupersedeIds.has(row.id) ? ['supersedes'] : []),
              ...(candidateFactKey && row.fact_key !== undefined
                && normalizeRiverFactKey(row.fact_key) === candidateFactKey ? ['fact_key'] : []),
            ],
          }))
          .filter((target) => target.via.length > 0);
        const supersedeTargets = supersedeTargetRows.map((target) => target.row);
        const temporaryException = isTemporaryExceptionText(quote) || isTemporaryExceptionText(summary);
        const effectiveSupersedeTargets = (temporaryException || resolvedSupersedeMode !== 'active')
          ? [] : supersedeTargets;
        if (temporaryException) {
          for (const row of supersedeTargets) {
            if (!supersedeBlockedIds.includes(row.id)) supersedeBlockedIds.push(row.id);
          }
        }
        // 去重豁免跟随「本候选意图取代的目标」：shadow 下新版也要能写入，
        // 否则审计永远等不到样本；off 与临时例外不豁免。
        const supersedeTargetIds = new Set(
          (temporaryException ? [] : supersedeTargets).map((row) => row.id),
        );

        let duplicateReason = '';
        for (const row of conversationRows) {
          const storedQuote = normalizeForQuoteMatch(row.quote);
          const sameSources = anchors.map(({ message }) => message).filter((message) => sharesSource(row, message));
          if (sameSources.some((message) => quotesOverlapInMessage(message.normalizedText, storedQuote, normalizedQuote))) {
            duplicateReason = 'duplicate_source_quote';
            break;
          }

          // A stored quote that cannot be located does not establish disjoint evidence.
          const clearlyDisjoint = storedQuote && sameSources.length > 0
            && sameSources.every((message) => message.normalizedText.includes(storedQuote));
          // 被本候选明确取代的旧版与新版摘要必然相似，不按重复处理。
          if (!supersedeTargetIds.has(row.id)
            && !clearlyDisjoint && jaccardBigrams(row.summary, summary) >= 0.55) {
            duplicateReason = 'duplicate_summary';
          }
        }
        if (duplicateReason) { rejected.push({ reason: duplicateReason, summary }); continue; }

        const fingerprint = digest([conversation, date, matchedMsg.key, summary, normalizedQuote]);
        const id = prefix + fingerprint.slice(0, 24);
        if (existingIds.has(id)) { rejected.push({ reason: 'duplicate_id', id }); continue; }

        const occurredAt = matchedMsg.at || nowMs;
        const entry = {
          id,
          conversation,
          tags,
          summary,
          quote: matchedMsg.rawText.slice(start, end),
          occurred_at: occurredAt,
          occurred_date: formatLocalIso(occurredAt),
          emotion_peak: Number(emotionPeak.toFixed(2)),
          importance,
          flow_state: 'active',
          state_reason: 'daily_ingest',
          // 2026-11-23：以前这里没有 decay_policy。召回侧读的是
          // `tributary?.decay_policy ?? 'standard'`，所以不崩，但衰减治理和
          // immune 配额统计都按「字段缺失」看着这 26 条支流 —— 它们既进不了
          // slow/immune 的治理面，也不在 river-policy 的管辖里，等于半个孤儿。
          // 显式写 standard，跟运行时兜底值一致，只是把隐式变成显式。
          decay_policy: 'standard',
          ingest_date: date,
          ...(receiptKey ? { ingest_turn_key: receiptKey } : {}),
          source_message_id: matchedMsg.id,
          source_message_key: matchedMsg.key,
          source_quote_start: start,
          source_quote_end: end,
          fact_fingerprint: fingerprint,
          fact_key: cand.fact_key ? String(cand.fact_key).trim() : undefined,
          state_history: [{
            from: 'ingest',
            to: 'active',
            reason: `每日沉淀自 ${date} 对话`,
            operator: 'river-ingest',
            at: nowMs,
          }],
          updated_at: nowMs,
          last_recalled_at: null,
          recall_count: 0,
        };
        if (entry.fact_key === undefined) delete entry.fact_key;
        if (effectiveSupersedeTargets.length) {
          entry.supersedes = effectiveSupersedeTargets.map((row) => row.id);
        }
        const requestedFollowUpId = typeof cand.follows_event_id === 'string' ? cand.follows_event_id.trim() : '';
        if (requestedFollowUpId) {
          const activePeers = conversationRows.filter((row) => isCurrentTributary(row, conversation, nowMs));
          const followParent = activePeers.find((row) => row.id === requestedFollowUpId);
          if (followParent && verifyFollowUpProgress(
            followParent,
            { ...entry, offset: [start, end] },
            nowMs,
            matchedMsg,
            activePeers,
          )) {
            entry.follows_event_id = followParent.id;
          }
        }

        if (isTributaryDeleted(latestDeletionIndex, entry, { conversation })
          || isMessageDeleted(latestDeletionIndex, { conversation, messageId: matchedMsg.id, sourceKey: matchedMsg.key })) {
          rejected.push({ reason: 'deleted_by_ledger', id, summary });
          continue;
        }

        existingIds.add(id);
        conversationRows.push(entry);
        entries.push(entry);
        addedIdsInPlan.push(id);
        if (resolvedSupersedeMode === 'shadow' && supersedeTargetRows.length) {
          supersedeAuditRows.push({
            at: new Date(nowMs).toISOString(),
            nowMs,
            conversation,
            date,
            mode: 'shadow',
            candidateId: id,
            targets: supersedeTargetRows.map((target) => ({ id: target.row.id, via: target.via })),
            blockedByTemporaryException: temporaryException,
          });
          if (!temporaryException) {
            for (const row of supersedeTargets) {
              if (!shadowSupersededIds.includes(row.id)) shadowSupersededIds.push(row.id);
            }
          }
        }
        // 复用 write-sync 的取代标记写法，与新条目同批原子落盘。
        for (const update of buildSupersedeUpdates(effectiveSupersedeTargets, id, nowMs)) {
          entries.push(update);
          const target = conversationRows.find((row) => row.id === update.id);
          if (target) Object.assign(target, update);
          if (!supersededIds.includes(update.id)) supersededIds.push(update.id);
        }
      }

      return { entries, result: { rejected, addedIds: addedIdsInPlan, supersededIds, supersedeBlockedIds, shadowSupersededIds, supersedeAuditRows } };
    }, { nowMs });
    const addedIds = planResult.addedIds;

    // shadow 审计在提交成功后落盘；写审计失败不回滚已提交的记忆，
    // 错误随返回值上报，避免静默丢样本。
    let supersedeAuditError = null;
    if (planResult.supersedeAuditRows?.length) {
      try {
        await appendFile(
          join(rRoot, 'supersede-shadow-audit.jsonl'),
          planResult.supersedeAuditRows.map((row) => JSON.stringify(row)).join('\n') + '\n',
          'utf8',
        );
      } catch (error) {
        supersedeAuditError = String(error?.message ?? error);
      }
    }

    // 按根合并各会话/日期进度。热账先提交，失败重跑仍按已写入的支流复核配额。
    await enqueueWrite(ingestStatePath, async () => {
      const state = await readIngestState(ingestStatePath);
      state[stateKey] = mergeProgress(state[stateKey], messages, { conversation, date, nowMs, addedIds, turnKey: receiptKey });
      await writeAtomicText(ingestStatePath, JSON.stringify(state, null, 2) + '\n');
    });
    return {
      addedIds,
      rejected: planResult.rejected,
      supersededIds: planResult.supersededIds,
      supersedeBlockedIds: planResult.supersedeBlockedIds,
      shadowSupersededIds: planResult.shadowSupersededIds,
      supersedeAuditError,
    };
  });
  if (!commit) return upToDate;
  const { addedIds, rejected, supersededIds, supersedeBlockedIds, shadowSupersededIds, supersedeAuditError } = commit;

  let vectorRefresh = null;
  if (addedIds.length > 0 && refreshVectors) {
    try {
      vectorRefresh = await refreshRiverVectorCache({ root: rRoot });
    } catch (error) {
      vectorRefresh = { ok: false, error: String(error?.message ?? error) };
    }
  }

  return {
    ok: true,
    date,
    conversation,
    count: messages.length,
    added: addedIds.length,
    ids: addedIds,
    supersededIds,
    supersedeBlockedIds,
    shadowSupersededIds,
    supersedeMode: resolvedSupersedeMode,
    ...(supersedeAuditError ? { supersedeAuditError } : {}),
    rejected,
    vectorRefresh,
  };
}

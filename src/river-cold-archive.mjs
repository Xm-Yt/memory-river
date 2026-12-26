/**
 * 记忆长河 V0.3 · 去噪冷档案按需检索与 Rerank 兜底模块 (river-cold-archive.mjs)
 *
 * 严格门控（零日常开销）：
 *   1. 仅当热河道最终召回 items.length === 0、且未触发 240 字短路与元讨论门时才由调用方触发；
 *   2. 复用本地 bge-small-zh-v1.5 粗排（300ms 超时），仅当冷库 top1.cosine >= coldPreCos (默认 0.52) 时
 *      才取前 coldTopK (默认 8) 条复用 river-rerank.mjs 调用硅基流动精排（600ms 硬超时 + 无感降级）；
 *   3. off 不查冷库；shadow 仅审计不改对外输出；active 命中 >= coldRerankThreshold (0.35) 取 Top-coldMaxItems (2)。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

import {
  buildTributaryEmbeddingText,
  computeCosine,
  DEFAULT_SEMANTIC_MODEL,
  DEFAULT_SEMANTIC_TIMEOUT_MS,
  embedQueryWithTimeout,
  isQueryEligibleForSemantic,
} from './river-semantic.mjs';
import {
  DEFAULT_RERANK_TIMEOUT_MS,
  rerankTributaries,
} from './river-rerank.mjs';
import { resolveRiverRoot } from './river-store.mjs';
import { embed as defaultLocalEmbed } from './lib/vectors.mjs';
import { LruMap } from './lib/lru-map.mjs';
import { isMessageDeleted, isTributaryDeleted, loadDeletionIndex } from './river-deletions.mjs';

export const COLD_ARCHIVE_FILENAME = 'cold-archive.jsonl';
export const COLD_VECTORS_FILENAME = 'cold-archive-vectors.json';

export const DEFAULT_COLD_PRE_COS = 0.52;
export const DEFAULT_COLD_TOP_K = 8;
export const DEFAULT_COLD_RERANK_THRESHOLD = 0.35;
export const DEFAULT_COLD_MAX_ITEMS = 2;

/**
 * 提取冷档记录可核验的单一会话归属（fail-closed）：
 * - 仅接受记录上明确标注的非空单会话字符串（conversation / source_conversation / sourceConversation）；
 * - 若记录同时标记了多个会话或未标注归属，返回 ''（默认跳过，绝不冒充当前会话）。
 */
export function resolveColdArchiveConversation(record) {
  if (!record || typeof record !== 'object') return '';
  if (Array.isArray(record.conversations) && record.conversations.length !== 1) return '';
  const singleFromArray = Array.isArray(record.conversations) ? String(record.conversations[0] ?? '').trim() : '';
  const direct = String(
    record.conversation ?? record.source_conversation ?? record.sourceConversation ?? singleFromArray ?? '',
  ).trim();
  return direct;
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

// 按 mtimeMs + size 缓存冷档案（LRU 有界），并对同版本并发加载复用 in-flight Promise
export const MAX_COLD_ARCHIVE_CACHE_ENTRIES = 16;
const memCache = new LruMap(MAX_COLD_ARCHIVE_CACHE_ENTRIES);
const inFlightLoads = new Map();

async function loadColdArchiveData(root) {
  const dir = resolveRiverRoot(root);
  const archivePath = join(dir, COLD_ARCHIVE_FILENAME);
  const vectorsPath = join(dir, COLD_VECTORS_FILENAME);
  if (!existsSync(archivePath) || !existsSync(vectorsPath)) {
    return null;
  }

  const [stA, stV] = await Promise.all([stat(archivePath), stat(vectorsPath)]);
  const cacheKey = `${archivePath}|${vectorsPath}`;
  const sig = `${stA.mtimeMs}:${stA.size}|${stV.mtimeMs}:${stV.size}`;
  const hit = memCache.get(cacheKey);
  if (hit && hit.sig === sig) {
    return hit.data;
  }

  const flightKey = `${cacheKey}::${sig}`;
  const existingFlight = inFlightLoads.get(flightKey);
  if (existingFlight) {
    return await existingFlight;
  }

  const loadPromise = (async () => {
    const [rawA, rawV] = await Promise.all([
      readFile(archivePath, 'utf8'),
      readFile(vectorsPath, 'utf8'),
    ]);
    const records = rawA
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter((r) => r && r.id && r.text);
    const vecData = JSON.parse(rawV);
    const vecItems = vecData?.items ?? {};
    const dims = Number(vecData?.dims ?? 0);
    const model = String(vecData?.model ?? DEFAULT_SEMANTIC_MODEL);

    const pairs = [];
    let mismatchedCount = 0;
    for (const rec of records) {
      const vecEntry = vecItems[rec.id];
      const v = vecEntry?.vector;
      if (!Array.isArray(v) || v.length === 0 || (dims && v.length !== dims)) {
        continue;
      }
      const tribLike = {
        id: rec.id,
        summary: rec.text,
        tags: Array.isArray(rec.tags) ? rec.tags : [],
      };
      // 校验冷档正文与向量指纹/原文/版本一致性，防止换版交错时旧向量给新正文打分
      const storedHash = String(vecEntry.text_sha256 ?? vecEntry.textHash ?? '').trim();
      if (storedHash) {
        const expectedEmbHash = sha256Hex(buildTributaryEmbeddingText(tribLike));
        const expectedRawHash = sha256Hex(String(rec.text).trim());
        if (storedHash !== expectedEmbHash && storedHash !== expectedRawHash) {
          mismatchedCount += 1;
          continue;
        }
      }
      if (typeof vecEntry.text === 'string' && vecEntry.text.trim()) {
        if (vecEntry.text.trim() !== String(rec.text).trim()) {
          mismatchedCount += 1;
          continue;
        }
      }
      if (vecEntry.version !== undefined && rec.version !== undefined && vecEntry.version !== rec.version) {
        mismatchedCount += 1;
        continue;
      }
      pairs.push({
        record: rec,
        // 兼容 river-rerank.mjs 的 buildTributaryEmbeddingText({ summary, tags })
        tribLike,
        vector: v,
      });
    }

    const data = { model, dims, pairs, mismatchedCount };
    memCache.set(cacheKey, { sig, data });
    return data;
  })();

  inFlightLoads.set(flightKey, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (inFlightLoads.get(flightKey) === loadPromise) {
      inFlightLoads.delete(flightKey);
    }
  }
}

export function renderColdArchiveRecallRows(items = [], { maxChars = 600 } = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const lines = [];
  let used = 0;
  for (const item of items) {
    const rec = item?.record ?? item;
    const dayTag = rec?.day ? rec.day : '早期';
    const body = String(rec?.text ?? '').trim();
    if (!body) continue;
    const line = `- 〔冷档案｜${dayTag}〕${body}`;
    if (used + line.length > maxChars) break;
    lines.push({ item, line });
    used += line.length;
  }
  return lines;
}

export function renderColdArchiveRecall(items, options) {
  return renderColdArchiveRecallRows(items, options).map(({ line }) => line).join('\n');
}

export async function recallColdArchive({
  query = '',
  conversation = '',
  root,
  mode = 'off',
  preCos = DEFAULT_COLD_PRE_COS,
  topK = DEFAULT_COLD_TOP_K,
  rerankThreshold = DEFAULT_COLD_RERANK_THRESHOLD,
  maxItems = DEFAULT_COLD_MAX_ITEMS,
  embedTimeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  rerankTimeoutMs = DEFAULT_RERANK_TIMEOUT_MS,
  embedFn = defaultLocalEmbed,
  fetchFn = globalThis.fetch,
  baseUrl,
  model,
  apiKey,
  env = process.env,
  retrievalBudget = null,
  deletionIndex = null,
  deletionRoot,
} = {}) {
  const cMode = ['off', 'shadow', 'active'].includes(String(mode ?? '').trim().toLowerCase())
    ? String(mode).trim().toLowerCase()
    : 'off';
  const t0 = Date.now();

  if (cMode === 'off') {
    return null;
  }

  const targetConv = String(conversation ?? '').trim();
  if (!targetConv) {
    return {
      ok: true,
      mode: cMode,
      calledEmbedding: false,
      calledRerank: false,
      degraded: false,
      timedOut: false,
      skippedReason: 'missing_conversation',
      reason: null,
      elapsedMs: Date.now() - t0,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: 0,
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  let activeDeletionIndex = deletionIndex;
  if (!activeDeletionIndex) {
    try {
      activeDeletionIndex = await loadDeletionIndex({ root: deletionRoot ?? root, readOnly: true });
    } catch (err) {
      return {
        ok: false,
        mode: cMode,
        calledEmbedding: false,
        calledRerank: false,
        degraded: true,
        timedOut: false,
        skippedReason: 'deletion_ledger_unavailable',
        reason: err?.code || 'DELETION_LEDGER_ERROR',
        elapsedMs: Date.now() - t0,
        preCos,
        rerankThreshold,
        topK,
        top1Cosine: 0,
        items: [],
        prompt: '',
        shadowItems: [],
        candidates: [],
        rerankPassedIds: [],
      };
    }
  }

  const trimmed = String(query ?? '').trim();
  if (!isQueryEligibleForSemantic(trimmed)) {
    return {
      ok: true,
      mode: cMode,
      calledEmbedding: false,
      calledRerank: false,
      degraded: false,
      timedOut: false,
      skippedReason: 'query_too_short',
      reason: null,
      elapsedMs: Date.now() - t0,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: 0,
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  let data = null;
  try {
    data = await loadColdArchiveData(root);
  } catch (err) {
    return {
      ok: false,
      mode: cMode,
      calledEmbedding: false,
      calledRerank: false,
      degraded: true,
      timedOut: false,
      skippedReason: null,
      reason: `load_cold_archive_failed:${String(err?.message ?? err).slice(0, 80)}`,
      elapsedMs: Date.now() - t0,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: 0,
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  if (!data || data.pairs.length === 0) {
    return {
      ok: false,
      mode: cMode,
      calledEmbedding: false,
      calledRerank: false,
      degraded: true,
      timedOut: false,
      skippedReason: 'no_cold_archive',
      reason: 'no_cold_archive',
      elapsedMs: Date.now() - t0,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: 0,
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  // 会话归属前置闸门：在计算 embedding / 余弦相似度与进入 rerank 之前严格按目标会话与删除账本过滤
  const eligiblePairs = data.pairs.filter((pair) => {
    if (resolveColdArchiveConversation(pair.record) !== targetConv) return false;
    if (isTributaryDeleted(activeDeletionIndex, pair.record, { conversation: targetConv })) return false;
    if (isMessageDeleted(activeDeletionIndex, {
      conversation: targetConv,
      messageId: pair.record?.message_id ?? pair.record?.source_id ?? pair.record?.id,
      sourceKey: pair.record?.source_key,
      fingerprint: pair.record?.fingerprint,
    })) return false;
    return true;
  });
  if (eligiblePairs.length === 0) {
    return {
      ok: true,
      mode: cMode,
      calledEmbedding: false,
      calledRerank: false,
      degraded: false,
      timedOut: false,
      skippedReason: 'no_matching_conversation_archive',
      reason: null,
      elapsedMs: Date.now() - t0,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: 0,
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  const skippedForBudget = (calledEmbedding) => ({
    ok: true, mode: cMode, calledEmbedding, calledRerank: false, degraded: true, timedOut: true,
    skippedReason: 'retrieval_deadline', items: [], prompt: '', elapsedMs: Date.now() - t0,
  });
  if (retrievalBudget && !retrievalBudget.hasTime()) return skippedForBudget(false);
  const embedRes = await embedQueryWithTimeout(trimmed, {
    timeoutMs: retrievalBudget?.cap(embedTimeoutMs) ?? embedTimeoutMs,
    embedFn,
  });
  if (!embedRes.ok || !embedRes.vector || (data.dims && embedRes.vector.length !== data.dims)) {
    return {
      ok: false,
      mode: cMode,
      calledEmbedding: true,
      calledRerank: false,
      degraded: true,
      timedOut: Boolean(embedRes.timedOut),
      skippedReason: null,
      reason: embedRes.error || 'cold_embed_failed',
      elapsedMs: Date.now() - t0,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: 0,
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  const ranked = [];
  for (const pair of eligiblePairs) {
    if (retrievalBudget?.remaining() === 0) return skippedForBudget(true);
    const c = computeCosine(embedRes.vector, pair.vector);
    ranked.push({
      pair,
      rawCosine: c,
      cosine: Number(c.toFixed(6)),
    });
  }
  ranked.sort((a, b) => b.rawCosine - a.rawCosine);

  const top1Cos = Number(ranked[0]?.rawCosine ?? 0);
  if (top1Cos < preCos) {
    return {
      ok: true,
      mode: cMode,
      calledEmbedding: true,
      calledRerank: false,
      degraded: false,
      timedOut: false,
      skippedReason: 'below_cold_pre_cos',
      reason: null,
      elapsedMs: Date.now() - t0,
      embedElapsedMs: embedRes.elapsedMs,
      preCos,
      rerankThreshold,
      topK,
      top1Cosine: Number(top1Cos.toFixed(6)),
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: ranked.slice(0, 3).map((r, i) => ({
        id: r.pair.record.id,
        day: r.pair.record.day,
        cosine: r.cosine,
        rankBefore: i + 1,
      })),
      rerankPassedIds: [],
    };
  }

  const safeTopK = Math.max(1, Math.floor(Number(topK) || DEFAULT_COLD_TOP_K));
  const safeMaxItems = Math.max(1, Math.floor(Number(maxItems) || DEFAULT_COLD_MAX_ITEMS));
  const topSlice = ranked.slice(0, safeTopK);
  const recordById = new Map(topSlice.map((r) => [r.pair.record.id, r.pair.record]));

  if (retrievalBudget && !retrievalBudget.hasTime()) return skippedForBudget(true);
  const rrRes = await rerankTributaries({
    query: trimmed,
    candidates: topSlice.map((r, idx) => ({
      trib: r.pair.tribLike,
      cosine: r.cosine,
      rankBefore: idx + 1,
    })),
    timeoutMs: retrievalBudget?.cap(rerankTimeoutMs) ?? rerankTimeoutMs,
    baseUrl,
    model,
    apiKey,
    env,
    fetchFn,
  });

  if (!rrRes.ok || rrRes.degraded) {
    return {
      ok: false,
      mode: cMode,
      calledEmbedding: true,
      calledRerank: rrRes.calledRerank,
      degraded: true,
      timedOut: Boolean(rrRes.timedOut),
      skippedReason: null,
      reason: rrRes.reason ?? 'cold_rerank_degraded',
      elapsedMs: Date.now() - t0,
      embedElapsedMs: embedRes.elapsedMs,
      rerankElapsedMs: rrRes.elapsedMs ?? 0,
      preCos,
      rerankThreshold,
      topK: safeTopK,
      top1Cosine: Number(top1Cos.toFixed(6)),
      items: [],
      prompt: '',
      shadowItems: [],
      candidates: [],
      rerankPassedIds: [],
    };
  }

  const candidates = rrRes.results.map((r) => {
    const rec = recordById.get(r.id);
    return {
      id: r.id,
      day: rec?.day ?? '',
      source: rec?.source ?? '',
      conversation: resolveColdArchiveConversation(rec),
      cosine: r.cosine,
      relevanceScore: r.relevanceScore,
      rankBefore: r.rankBefore,
      rankAfter: r.rankAfter,
      rankDelta: r.rankDelta,
      passedThreshold: r.rawRelevanceScore >= rerankThreshold,
      preview: String(rec?.text ?? '').slice(0, 60),
    };
  });

  const passed = rrRes.results
    .filter((r) => r.rawRelevanceScore >= rerankThreshold)
    .slice(0, safeMaxItems)
    .map((r) => {
      const rec = recordById.get(r.id);
      return {
        id: r.id,
        record: rec,
        conversation: resolveColdArchiveConversation(rec),
        cosine: r.cosine,
        relevanceScore: r.relevanceScore,
      };
    })
    .filter((x) => Boolean(x.record) && x.conversation === targetConv);

  const renderedPrompt = renderColdArchiveRecall(passed);
  const rerankPassedIds = passed.map((x) => x.id);

  return {
    ok: true,
    mode: cMode,
    calledEmbedding: true,
    calledRerank: true,
    degraded: false,
    timedOut: false,
    skippedReason: null,
    reason: null,
    elapsedMs: Date.now() - t0,
    embedElapsedMs: embedRes.elapsedMs,
    rerankElapsedMs: rrRes.elapsedMs ?? 0,
    model: rrRes.model ?? null,
    preCos,
    rerankThreshold,
    topK: safeTopK,
    top1Cosine: Number(top1Cos.toFixed(6)),
    items: cMode === 'active' ? passed : [],
    prompt: cMode === 'active' ? renderedPrompt : '',
    shadowItems: passed.map((x) => ({
      id: x.id,
      day: x.record.day,
      relevanceScore: x.relevanceScore,
      cosine: x.cosine,
      preview: String(x.record.text ?? '').slice(0, 80),
    })),
    candidates,
    rerankPassedIds,
  };
}

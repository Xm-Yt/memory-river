/**
 * 记忆长河 V0.3 · 轻量语义召回与 Sidecar 向量缓存模块 (river-semantic.mjs)
 *
 * 严格遵循 Memory River v0.3 semantic-recall design：
 *   1. 复用项目现成的本地 ONNX Embedding 模型（vectors.mjs → Xenova/bge-small-zh-v1.5，512 维，热查询 ~4ms）。
 *   2. Sidecar 向量缓存独立存放于 <riverRoot>/river-vectors.json（同时兼容读取设计稿里的 river-embedding-cache.json），
 *      按 model + dims + text_sha256(JSON.stringify([summary, tags])) 校验失效，绝不污染 river-state.jsonl。
 *   3. 入口短句保护：空句或少于 4 个汉字/字母/数字的查询直接跳过 Embedding（调用 0 次）。
 *   4. 300ms 硬超时（可配置）与静默无感降级：超时、异常、无有效缓存时返回降级状态，绝不阻塞主对话。
 *   5. 预热与离线刷新：refreshRiverVectorCache({ root }) 可供离线脚本构建/刷新 sidecar；召回时严格只读。
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeAtomicText } from './lib/atomic-text.mjs';
import { LruMap } from './lib/lru-map.mjs';

import { createRiverStore, enqueueWrite, resolveRiverRoot } from './river-store.mjs';
import { embed as defaultLocalEmbed, cosine as defaultCosine } from './lib/vectors.mjs';

export const DEFAULT_SEMANTIC_MODEL = 'Xenova/bge-small-zh-v1.5@fp32';
export const DEFAULT_SEMANTIC_DIMS = 512;
export const DEFAULT_SEMANTIC_TIMEOUT_MS = 300;
export const DEFAULT_T_COS = 0.61;
export const DEFAULT_T_COS_MID = 0.55;
export const DEFAULT_MARGIN_MIN = 0.035;
export const DEFAULT_T_FINAL = 0.009;
export const SEMANTIC_WEIGHT = 0.45;
export const MIN_SEMANTIC_QUERY_ALNUM_CJK = 4;

/** 默认 sidecar 文件名（用户要求 river-vectors.json，只读时也兼容 fallback 到 river-embedding-cache.json）。 */
export const VECTOR_CACHE_FILENAME = 'river-vectors.json';
export const LEGACY_CACHE_FILENAME = 'river-embedding-cache.json';

/** 固定序列化 [summary, tags] 用于计算哈希与嵌入文本。 */
export function buildTributaryEmbeddingText(tributary = {}) {
  const summary = String(tributary?.summary || tributary?.text || '').trim();
  const tags = Array.isArray(tributary?.tags)
    ? tributary.tags.map((t) => String(t ?? '').trim()).filter(Boolean)
    : [];
  return JSON.stringify([summary, tags]);
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

/** 统计查询中的汉字、字母、数字个数；少于 4 个不触发语义 Embedding。 */
export function countSemanticQueryUnits(query = '') {
  const matches = String(query ?? '').match(/[\u4e00-\u9fffA-Za-z0-9]/g);
  return matches ? matches.length : 0;
}

export function isQueryEligibleForSemantic(query = '') {
  return countSemanticQueryUnits(query) >= MIN_SEMANTIC_QUERY_ALNUM_CJK;
}

/** 稳健余弦相似度（支持未归一化向量，向量长度不符返回 0）。 */
export function computeCosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function resolveVectorCachePath({ root, cachePath } = {}) {
  if (cachePath && String(cachePath).trim()) return String(cachePath).trim();
  const rRoot = resolveRiverRoot(root);
  const primary = join(rRoot, VECTOR_CACHE_FILENAME);
  if (existsSync(primary)) return primary;
  const legacy = join(rRoot, LEGACY_CACHE_FILENAME);
  if (existsSync(legacy)) return legacy;
  return primary;
}

export const MAX_VECTOR_CACHE_SNAPSHOTS = 32;
const vectorCacheSnapshots = new LruMap(MAX_VECTOR_CACHE_SNAPSHOTS);
const vectorCacheInFlight = new Map();

/** 只读加载 sidecar 向量缓存；按 mtimeMs + size 复用内存快照并合并同版本并发加载；不存在或损坏返回 null。 */
export async function readVectorCache({ root, cachePath } = {}) {
  const target = resolveVectorCachePath({ root, cachePath });
  try {
    const st = await stat(target);
    const sig = `${st.mtimeMs}:${st.size}`;
    const hit = vectorCacheSnapshots.get(target);
    if (hit && hit.sig === sig) {
      return hit.data;
    }

    const flightKey = `${target}::${sig}`;
    const existingFlight = vectorCacheInFlight.get(flightKey);
    if (existingFlight) {
      return await existingFlight;
    }

    const loadPromise = (async () => {
      const raw = await readFile(target, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.items || typeof parsed.items !== 'object') {
        return null;
      }
      const dims = Number(parsed.dims);
      const model = String(parsed.model ?? '').trim();
      if (!model || !Number.isFinite(dims) || dims <= 0) return null;
      const data = {
        model,
        dims,
        items: parsed.items,
        cachePath: target,
      };
      vectorCacheSnapshots.set(target, { sig, data });
      return data;
    })();

    vectorCacheInFlight.set(flightKey, loadPromise);
    try {
      return await loadPromise;
    } finally {
      if (vectorCacheInFlight.get(flightKey) === loadPromise) {
        vectorCacheInFlight.delete(flightKey);
      }
    }
  } catch {
    return null;
  }
}

/** 校验某条支流的 sidecar 向量是否有效（模型、维数、text_sha256 必须全部匹配）。 */
export function getValidCachedVector(cache, tributary, { expectedModel = '' } = {}) {
  if (!cache || !tributary?.id) return null;
  if (expectedModel && cache.model !== expectedModel) return null;
  const entry = cache.items?.[tributary.id];
  if (!entry || !Array.isArray(entry.vector) || entry.vector.length !== cache.dims) return null;
  const expectedHash = sha256Hex(buildTributaryEmbeddingText(tributary));
  if (String(entry.text_sha256 ?? '') !== expectedHash) return null;
  return entry.vector;
}

/**
 * 离线构建或增量刷新 sidecar 向量缓存（不进入主对话热路径，绝不改写 river-state.jsonl）。
 */
export async function refreshRiverVectorCache({
  root,
  cachePath,
  model = DEFAULT_SEMANTIC_MODEL,
  embedFn = defaultLocalEmbed,
} = {}) {
  const rRoot = resolveRiverRoot(root);
  const target = resolve(cachePath && String(cachePath).trim() || join(rRoot, VECTOR_CACHE_FILENAME));

  const store = createRiverStore({ root: rRoot });
  const all = await store.listAllTributaries();
  const prevCache = await readVectorCache({ cachePath: target });
  const reusePrev = prevCache && prevCache.model === model;

  const computed = new Map();
  let dims = reusePrev ? prevCache.dims : 0;

  for (const trib of all) {
    const id = String(trib?.id ?? '').trim();
    if (!id) continue;
    const text = buildTributaryEmbeddingText(trib);
    const hash = sha256Hex(text);

    if (reusePrev) {
      const old = prevCache.items?.[id];
      if (old && old.text_sha256 === hash && Array.isArray(old.vector) && old.vector.length === prevCache.dims) {
        continue;
      }
    }

    const vec = await embedFn(text);
    if (!Array.isArray(vec) || vec.length === 0) continue;
    if (!dims) dims = vec.length;
    if (vec.length !== dims) continue;

    computed.set(id, {
      text_sha256: hash,
      vector: vec.map((n) => Number(Number(n).toFixed(6))),
    });
  }

  return enqueueWrite(target, async () => {
    const [latestRows, latestCache] = await Promise.all([
      store.listAllTributaries(),
      readVectorCache({ cachePath: target }),
    ]);
    const latest = latestCache?.model === model ? latestCache : null;
    const commitDims = latest?.dims || dims || DEFAULT_SEMANTIC_DIMS;
    const items = Object.create(null);
    let embeddedCount = 0;
    let reusedCount = 0;
    for (const row of latestRows) {
      if (getValidCachedVector(latest, row, { expectedModel: model })) {
        items[row.id] = latest.items[row.id];
        reusedCount += 1;
        continue;
      }
      const fresh = computed.get(row.id);
      if (fresh?.vector.length === commitDims &&
          fresh.text_sha256 === sha256Hex(buildTributaryEmbeddingText(row))) {
        items[row.id] = fresh;
        embeddedCount += 1;
      }
    }
    const payload = { model, dims: commitDims, updated_at: new Date().toISOString(), items };
    await writeAtomicText(target, JSON.stringify(payload, null, 2) + '\n');
    return {
      ok: true, cachePath: target, model, dims: commitDims,
      total: Object.keys(items).length, embeddedCount, reusedCount,
    };
  });
}

/** 预热本地 Embedding 模型（可由进程启动后后台非阻塞调用，避免首轮冷启动超 300ms）。 */
export async function warmupSemanticModel(embedFn = defaultLocalEmbed) {
  try {
    await embedFn('预热');
    return true;
  } catch {
    return false;
  }
}

/** 带硬超时熔断的查询向量计算（尽可能通过 AbortSignal 取消）。 */
export async function embedQueryWithTimeout(
  query,
  {
    timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
    embedFn = defaultLocalEmbed,
  } = {},
) {
  const t0 = Date.now();
  const limitMs = Math.max(1, Number(timeoutMs) || DEFAULT_SEMANTIC_TIMEOUT_MS);
  const controller = new AbortController();
  let timer = null;

  try {
    const embedPromise = Promise.resolve().then(() => embedFn(query, { signal: controller.signal }));
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new Error(`semantic_embedding_timeout_${limitMs}ms`));
        reject(new Error(`semantic_embedding_timeout_${limitMs}ms`));
      }, limitMs);
    });

    const vector = await Promise.race([embedPromise, timeoutPromise]);
    // 防止超时后原 promise 抛未捕获异常
    embedPromise.catch(() => {});

    const elapsedMs = Date.now() - t0;
    if (!Array.isArray(vector) || vector.length === 0) {
      return { ok: false, vector: null, elapsedMs, error: 'empty_embedding_vector' };
    }
    return { ok: true, vector, elapsedMs, error: null };
  } catch (err) {
    return {
      ok: false,
      vector: null,
      elapsedMs: Date.now() - t0,
      timedOut: /timeout/i.test(String(err?.message ?? '')),
      error: String(err?.message ?? err),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 针对已通过 conversation / flow_state==='active' / 因果门预过滤的支流列表，计算语义余弦相似度。
 * 返回 Map<id, { cosine: number, semanticTrigger: number, passedThreshold: boolean }> 以及审计元数据。
 */
export async function scoreTributariesSemantically({
  query = '',
  activeTributaries = [],
  root,
  cachePath,
  cache: preloadedCache = null,
  model = DEFAULT_SEMANTIC_MODEL,
  tCos = DEFAULT_T_COS,
  tCosMid = DEFAULT_T_COS_MID,
  marginMin = DEFAULT_MARGIN_MIN,
  timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS,
  embedFn = defaultLocalEmbed,
  cosineFn = computeCosine,
  retrievalBudget = null,
} = {}) {
  const t0 = Date.now();
  const budgetExpired = { ok: false, degraded: true, timedOut: true, skippedReason: 'retrieval_deadline' };

  if (!isQueryEligibleForSemantic(query)) {
    return {
      ok: true,
      calledEmbedding: false,
      degraded: false,
      skippedReason: 'query_too_short',
      elapsedMs: Date.now() - t0,
      tCos,
      tCosMid,
      marginMin,
      top1Margin: null,
      scoresById: new Map(),
      topCandidates: [],
    };
  }

  const cache = preloadedCache || (await readVectorCache({ root, cachePath }));
  if (!cache || !cache.items || Object.keys(cache.items).length === 0) {
    return {
      ok: false,
      calledEmbedding: false,
      degraded: true,
      skippedReason: 'no_valid_vector_cache',
      elapsedMs: Date.now() - t0,
      tCos,
      tCosMid,
      marginMin,
      top1Margin: null,
      scoresById: new Map(),
      topCandidates: [],
    };
  }

  if (model && cache.model !== model) {
    return {
      ok: false,
      calledEmbedding: false,
      degraded: true,
      skippedReason: 'cache_model_mismatch',
      elapsedMs: Date.now() - t0,
      tCos,
      tCosMid,
      marginMin,
      top1Margin: null,
      scoresById: new Map(),
      topCandidates: [],
    };
  }

  // 先检查这批活跃支流中是否至少有 1 条有效缓存向量，避免白调 Embedding
  const validPairs = [];
  for (const trib of activeTributaries) {
    if (retrievalBudget?.remaining() === 0) return budgetExpired;
    const vec = getValidCachedVector(cache, trib, { expectedModel: cache.model });
    if (vec) validPairs.push({ trib, vec });
  }
  if (validPairs.length === 0) {
    return {
      ok: false,
      calledEmbedding: false,
      degraded: true,
      skippedReason: 'no_matching_cached_vectors',
      elapsedMs: Date.now() - t0,
      tCos,
      tCosMid,
      marginMin,
      top1Margin: null,
      scoresById: new Map(),
      topCandidates: [],
    };
  }

  if (retrievalBudget && !retrievalBudget.hasTime()) {
    return budgetExpired;
  }
  const embedRes = await embedQueryWithTimeout(query, {
    timeoutMs: retrievalBudget?.cap(timeoutMs) ?? timeoutMs, embedFn,
  });
  if (!embedRes.ok || !embedRes.vector || embedRes.vector.length !== cache.dims) {
    return {
      ok: false,
      calledEmbedding: true,
      degraded: true,
      timedOut: Boolean(embedRes.timedOut),
      error: embedRes.error || 'dims_mismatch',
      elapsedMs: Date.now() - t0,
      tCos,
      tCosMid,
      marginMin,
      top1Margin: null,
      scoresById: new Map(),
      topCandidates: [],
    };
  }

  const scoresById = new Map();
  const ranked = [];
  for (const { trib, vec } of validPairs) {
    if (retrievalBudget?.remaining() === 0) return { ...budgetExpired, calledEmbedding: true };
    const c = Number(cosineFn(embedRes.vector, vec));
    const safeCos = Number.isFinite(c) ? c : 0;
    const entry = {
      id: trib.id,
      cosine: Number(safeCos.toFixed(6)),
      rawCosine: safeCos,
      semanticTrigger: 0,
      passedThreshold: false,
      passReason: null,
    };
    ranked.push(entry);
  }

  ranked.sort((a, b) => b.rawCosine - a.rawCosine);

  // 两段式过门判定：
  //   1. 任意活跃候选 cosine >= tCos → 高分直通；
  //   2. 仅针对 Top-1 活跃候选：tCosMid <= cosine < tCos 且 (top1 - top2) >= marginMin → 中分段 margin 放行。
  const top1Margin = ranked.length > 0
    ? ranked[0].rawCosine - (ranked[1]?.rawCosine ?? 0)
    : 0;

  for (let i = 0; i < ranked.length; i += 1) {
    const entry = ranked[i];
    if (entry.rawCosine >= tCos) {
      entry.passedThreshold = true;
      entry.passReason = 'high_cosine';
      entry.semanticTrigger = SEMANTIC_WEIGHT * entry.rawCosine;
    } else if (
      i === 0 &&
      entry.rawCosine >= tCosMid &&
      entry.rawCosine < tCos &&
      top1Margin >= marginMin
    ) {
      entry.passedThreshold = true;
      entry.passReason = 'mid_margin';
      entry.semanticTrigger = SEMANTIC_WEIGHT * entry.rawCosine;
    }
    scoresById.set(entry.id, entry);
  }

  return {
    ok: true,
    calledEmbedding: true,
    degraded: false,
    skippedReason: null,
    elapsedMs: Date.now() - t0,
    embedElapsedMs: embedRes.elapsedMs,
    model: cache.model,
    dims: cache.dims,
    tCos,
    tCosMid,
    marginMin,
    top1Margin: Number(top1Margin.toFixed(6)),
    scoresById,
    rankedCandidates: ranked.map(({ id, cosine, rawCosine, passedThreshold, passReason }) => ({
      id,
      cosine,
      rawCosine,
      passedThreshold,
      passReason,
    })),
    topCandidates: ranked.slice(0, 5).map(({ id, cosine, passedThreshold, passReason }) => ({
      id,
      cosine,
      passedThreshold,
      passReason,
    })),
  };
}

export { defaultCosine };

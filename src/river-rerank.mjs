/**
 * 记忆长河 V0.3 · 热河道轻量 Rerank 精排模块 (river-rerank.mjs)
 *
 * 对接硅基流动 BAAI/bge-reranker-v2-m3（或其他兼容 /v1/rerank 接口）：
 *   1. 配置优先读取 RIVER_RERANK_*，兼容旧的 RERANK_*；
 *   2. 精排 Key 还可回退到 SILICONFLOW_API_KEY；
 *   3. 文档文本拼接与 sidecar 向量缓存保持一致（buildTributaryEmbeddingText: JSON.stringify([summary, tags])）；
 *   4. AbortController 600ms 硬超时（可配置）+ 全路径捕获异常，返回 { degraded: true, reason, elapsedMs }，
 *      绝不抛错中断主对话。
 */
import { buildTributaryEmbeddingText } from './river-semantic.mjs';

export const DEFAULT_RERANK_BASE_URL = 'https://api.siliconflow.cn/v1/rerank';
export const DEFAULT_RERANK_MODEL = 'BAAI/bge-reranker-v2-m3';
export const DEFAULT_RERANK_TIMEOUT_MS = 600;
export const DEFAULT_RERANK_PRE_COS = 0.50;
export const DEFAULT_RERANK_MIN_CANDIDATE_COS = 0.48;
export const DEFAULT_RERANK_TOP_K = 5;
export const DEFAULT_RERANK_THRESHOLD = 0.50;

function resolveRerankConfig(env = process.env) {
  for (const prefix of ['RIVER_RERANK', 'RERANK']) {
    const baseUrl = String(env?.[prefix + '_BASE_URL'] ?? '').trim();
    const apiKey = String(env?.[prefix + '_API_KEY'] ?? '').trim();
    if (baseUrl && apiKey) {
      const model = String(env?.[prefix + '_MODEL'] ?? '').trim() || DEFAULT_RERANK_MODEL;
      return { baseUrl, apiKey, model };
    }
  }
  return {
    baseUrl: DEFAULT_RERANK_BASE_URL,
    apiKey: String(env?.SILICONFLOW_API_KEY ?? '').trim(),
    model: DEFAULT_RERANK_MODEL,
  };
}

export function resolveRerankApiKey(env = process.env) {
  return resolveRerankConfig(env).apiKey;
}

export function resolveRerankBaseUrl(env = process.env) {
  return resolveRerankConfig(env).baseUrl;
}

export function resolveRerankModel(env = process.env) {
  return resolveRerankConfig(env).model;
}

/**
 * 调用云端 Rerank API 对已通过前置过滤与粗排门控的活跃支流候选精排。
 * candidates 元素结构：{ trib, cosine, rankBefore }
 */
export async function rerankTributaries({
  query = '',
  candidates = [],
  timeoutMs = DEFAULT_RERANK_TIMEOUT_MS,
  baseUrl,
  model,
  apiKey,
  env = process.env,
  fetchFn = globalThis.fetch,
} = {}) {
  const t0 = Date.now();
  const list = Array.isArray(candidates) ? candidates.filter((c) => c?.trib?.id) : [];
  const config = resolveRerankConfig(env);
  const explicitUrl = String(baseUrl ?? '').trim();
  const resolvedUrl = explicitUrl || config.baseUrl;
  const resolvedModel = String(model ?? '').trim() || (explicitUrl && explicitUrl !== config.baseUrl
    ? DEFAULT_RERANK_MODEL : config.model);

  if (list.length === 0) {
    return {
      ok: true,
      calledRerank: false,
      degraded: false,
      timedOut: false,
      reason: 'no_candidates',
      elapsedMs: Date.now() - t0,
      model: resolvedModel,
      results: [],
      scoresById: new Map(),
    };
  }

  const key = apiKey !== undefined
    ? String(apiKey ?? '').trim()
    : (resolvedUrl === config.baseUrl ? config.apiKey : '');
  if (!key) {
    return {
      ok: false,
      calledRerank: false,
      degraded: true,
      timedOut: false,
      reason: 'missing_api_key',
      elapsedMs: Date.now() - t0,
      model: resolvedModel,
      results: [],
      scoresById: new Map(),
    };
  }

  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      calledRerank: false,
      degraded: true,
      timedOut: false,
      reason: 'fetch_unavailable',
      elapsedMs: Date.now() - t0,
      model: resolvedModel,
      results: [],
      scoresById: new Map(),
    };
  }

  const safeTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : DEFAULT_RERANK_TIMEOUT_MS;
  const documents = list.map((c) => buildTributaryEmbeddingText(c.trib));
  const payload = {
    model: resolvedModel,
    query: String(query ?? ''),
    documents,
    top_n: list.length,
    return_documents: false,
  };

  const controller = new AbortController();
  let timer = null;
  let timedOut = false;

  try {
    const requestPromise = (async () => {
      const res = await fetchFn(resolvedUrl, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res?.ok) return { status: res?.status ?? 'unknown', ok: false };
      return { data: await res.json(), ok: true };
    })();

    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
        reject(new Error(`rerank_timeout_${safeTimeout}ms`));
      }, safeTimeout);
      if (typeof timer.unref === 'function') timer.unref();
    });

    const result = await Promise.race([requestPromise, timeoutPromise]);
    if (!result.ok) {
      return {
        ok: false,
        calledRerank: true,
        degraded: true,
        timedOut: false,
        reason: `http_${result.status}`,
        elapsedMs: Date.now() - t0,
        model: resolvedModel,
        results: [],
        scoresById: new Map(),
      };
    }

    const { data } = result;
    const rawResults = Array.isArray(data?.results) ? data.results : null;
    if (!rawResults) {
      return {
        ok: false,
        calledRerank: true,
        degraded: true,
        timedOut: false,
        reason: 'invalid_response_format',
        elapsedMs: Date.now() - t0,
        model: resolvedModel,
        results: [],
        scoresById: new Map(),
      };
    }

    const parsed = [];
    const seenIdx = new Set();
    for (const row of rawResults) {
      const idx = Number(row?.index);
      const score = Number(row?.relevance_score);
      if (!Number.isInteger(idx) || idx < 0 || idx >= list.length || seenIdx.has(idx)) continue;
      if (!Number.isFinite(score)) continue;
      seenIdx.add(idx);
      const cand = list[idx];
      parsed.push({
        id: cand.trib.id,
        index: idx,
        cosine: Number(cand.cosine ?? 0),
        relevanceScore: Number(score.toFixed(6)),
        rawRelevanceScore: score,
        rankBefore: Number(cand.rankBefore ?? idx + 1),
      });
    }

    if (parsed.length === 0) {
      return {
        ok: false,
        calledRerank: true,
        degraded: true,
        timedOut: false,
        reason: 'empty_rerank_results',
        elapsedMs: Date.now() - t0,
        model: resolvedModel,
        results: [],
        scoresById: new Map(),
      };
    }

    parsed.sort((a, b) => b.rawRelevanceScore - a.rawRelevanceScore);

    const scoresById = new Map();
    const results = parsed.map((item, i) => {
      const rankAfter = i + 1;
      const entry = {
        id: item.id,
        cosine: item.cosine,
        relevanceScore: item.relevanceScore,
        rawRelevanceScore: item.rawRelevanceScore,
        rankBefore: item.rankBefore,
        rankAfter,
        rankDelta: item.rankBefore - rankAfter,
      };
      scoresById.set(entry.id, entry);
      return entry;
    });

    return {
      ok: true,
      calledRerank: true,
      degraded: false,
      timedOut: false,
      reason: null,
      elapsedMs: Date.now() - t0,
      model: resolvedModel,
      results,
      scoresById,
    };
  } catch (err) {
    const msg = String(err?.message ?? err ?? 'unknown_error');
    const isTimeout = timedOut || err?.name === 'AbortError' || /timeout|abort/i.test(msg);
    return {
      ok: false,
      calledRerank: true,
      degraded: true,
      timedOut: isTimeout,
      reason: isTimeout ? `timeout_${safeTimeout}ms` : msg.slice(0, 120),
      elapsedMs: Date.now() - t0,
      model: resolvedModel,
      results: [],
      scoresById: new Map(),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

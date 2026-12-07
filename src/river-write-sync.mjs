/** Committed Markdown memory and its hot-river projection. */
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { writeAtomicText } from './lib/atomic-text.mjs';

function applyMemoryWrite(existingText, line, plan) {
  const rows = String(existingText ?? '').split('\n');
  if (plan.action === 'append') {
    const trimmed = String(existingText ?? '').replace(/\n*$/, '');
    return `${trimmed}\n${line}\n`;
  }
  rows[plan.index] = line;
  return rows.join('\n');
}
import { buildSupersedeUpdates, isActiveTributary, isTemporaryExceptionText, isTributaryExpired, normalizeRiverFactKey, normalizeSupersedeIds, resolveImmuneLimits } from './river-policy.mjs';

import { createRiverStore, enqueueWrite, resolveRiverRoot } from './river-store.mjs';
import { getRiverMode, resolveProductionRiverRoot } from './river-bridge.mjs';
import {
  buildTributaryEmbeddingText,
  DEFAULT_SEMANTIC_MODEL,
  embedQueryWithTimeout,
  getValidCachedVector,
  readVectorCache,
  sha256Hex,
  VECTOR_CACHE_FILENAME,
} from './river-semantic.mjs';
import { embed as defaultLocalEmbed } from './lib/vectors.mjs';

function formatCompactDate(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/** 从 subject 与 fact 自动提取干净 tags（优先 subject + 引号内短语，最多 5 个）。 */
export function extractMemoryTags(subject = '', fact = '') {
  const tags = [];
  const seen = new Set();
  const push = (raw) => {
    const s = String(raw ?? '').trim();
    if (!s || s.length < 2 || s.length > 20 || seen.has(s)) return;
    seen.add(s);
    tags.push(s);
  };

  push(subject);
  const quoteMatches = String(fact ?? '').matchAll(/[「『“"]([^」』”"\r\n]{2,16})[」』”"]/g);
  for (const m of quoteMatches) {
    if (tags.length >= 5) break;
    push(m[1]);
  }
  return tags;
}

async function upsertSingleVectorCacheEntry({ root, trib, vector, model = DEFAULT_SEMANTIC_MODEL, nowMs = Date.now() }) {
  const dir = resolveRiverRoot(root);
  const cachePath = resolve(dir, VECTOR_CACHE_FILENAME);
  return enqueueWrite(cachePath, async () => {
    const cache = await readVectorCache({ cachePath });
    const existing = cache?.model === model ? cache : null;
    if (getValidCachedVector(existing, trib, { expectedModel: model })) return false;
    if (existing && existing.dims !== vector.length) {
      throw new Error('vector_dimension_mismatch');
    }
    const items = { ...existing?.items };
    const text = buildTributaryEmbeddingText(trib);
    items[trib.id] = {
      text_sha256: sha256Hex(text),
      vector,
      updated_at: nowMs,
    };
    const payload = {
      version: 1,
      model,
      dims: existing?.dims || vector.length,
      updated_at: nowMs,
      items,
    };
    await writeAtomicText(cachePath, JSON.stringify(payload));
    return true;
  });
}

function sameFactKey(row, key) {
  if (row.fact_key !== undefined) return normalizeRiverFactKey(row.fact_key) === key;
  // 旧版显式写入只留了标题前缀或首标签。日沉淀与种子标签不代表事实键。
  if (!String(row.id).startsWith('trib-mem-') && row.state_reason !== 'write_memory_sync') return false;
  const summary = String(row.summary ?? '');
  const tag = row.tags?.[0];
  if (tag && summary.startsWith(tag)) return normalizeRiverFactKey(tag) === key;
  const separator = summary.indexOf('：');
  return (key.length < 2 || key.length > 20) && separator >= 0 &&
    normalizeRiverFactKey(summary.slice(0, separator)) === key;
}

/** 单条支流非阻塞向量同步，供 write_memory 与自醒写入共用。 */
export async function syncTributaryVector({
  root,
  tributary,
  embedFn = defaultLocalEmbed,
  embedTimeoutMs,
  model = DEFAULT_SEMANTIC_MODEL,
  nowMs = Date.now(),
} = {}) {
  if (!tributary?.id || typeof embedFn !== 'function') {
    return { vectorUpdated: false, vectorPending: false };
  }
  const rRoot = resolveRiverRoot(root);
  const cache = await readVectorCache({ root: rRoot });
  if (getValidCachedVector(cache, tributary, { expectedModel: model })) {
    return { vectorUpdated: false, vectorPending: false };
  }

  const embedded = await embedQueryWithTimeout(buildTributaryEmbeddingText(tributary), {
    embedFn,
    timeoutMs: embedTimeoutMs,
  });
  let vectorError = embedded.ok ? null : embedded.error;
  let vectorUpdated = false;
  if (embedded.vector) {
    try {
      vectorUpdated = await upsertSingleVectorCacheEntry({
        root: rRoot,
        trib: tributary,
        vector: embedded.vector,
        model,
        nowMs,
      });
    } catch (error) {
      vectorError = String(error?.code || error?.message || 'vector_write_failed').slice(0, 120);
    }
  }
  return {
    vectorUpdated,
    vectorPending: !embedded.vector || Boolean(vectorError),
    ...(vectorError ? { vectorError } : {}),
  };
}

/** 热账先按最新事实提交，向量在账本写锁外计算。 */
export async function syncWriteMemoryToRiver({
  conversation = 'desktop:main',
  subject = '',
  fact = '',
  opId = randomUUID(),
  turnKey = opId,
  nowMs = Date.now(),
  dataDir = process.env.RIVER_DATA_DIR || './data',
  riverRoot,
  modeFile,
  env = process.env,
  decayPolicy = 'slow',
  decayPolicySetBy = '',
  embedFn = defaultLocalEmbed,
  embedTimeoutMs,
  model = DEFAULT_SEMANTIC_MODEL,
} = {}) {
  const mode = getRiverMode({ dataDir, modeFile, env });
  if (mode !== 'active') {
    return { ok: true, synced: false, reason: 'river_not_active', mode, op_id: opId };
  }

  const title = String(subject ?? '').trim();
  const key = normalizeRiverFactKey(title);
  const body = String(fact ?? '').trim();
  if (!key || !body) {
    return { ok: false, synced: false, reason: 'empty_subject_or_fact', op_id: opId };
  }

  const conv = String(conversation ?? '').trim() || 'desktop:main';
  const policy = ['slow', 'immune', 'standard'].includes(decayPolicy) ? decayPolicy : 'slow';
  const setBy = String(decayPolicySetBy ?? '').trim().slice(0, 40);
  const rRoot = resolve(resolveProductionRiverRoot({ root: riverRoot, dataDir, env }));
  const summary = body.startsWith(title) ? body : title + '：' + body;
  const receiptKey = String(turnKey ?? '').trim() || opId;
  const sameFact = (row) => {
    if (row?.fact_text !== undefined) return row.fact_text === body;
    const oldSummary = String(row?.summary ?? '');
    if (oldSummary === summary) return true;
    const separator = oldSummary.indexOf('：');
    return separator >= 0 && normalizeRiverFactKey(oldSummary.slice(0, separator)) === key &&
      oldSummary.slice(separator + 1) === body;
  };
  const id = 'trib-mem-' + formatCompactDate(nowMs) + '-' +
    sha256Hex(JSON.stringify([conv, key, opId])).slice(0, 24);
  const store = createRiverStore({ root: rRoot, immuneLimits: resolveImmuneLimits(env) });

  const { rows, result } = await store.writeTributaries((latest) => {
    const sameKey = latest.filter((row) => row.conversation === conv && sameFactKey(row, key));
    const byRecency = (a, b) => Number(b.valid_from ?? b.occurred_at) - Number(a.valid_from ?? a.occurred_at);
    const current = sameKey.filter((row) => isActiveTributary(row, nowMs)).sort(byRecency);
    const recorded = sameKey.find((row) => row.op_id === opId || row.write_turn_keys?.includes(receiptKey));
    const previous = current[0];
    const duplicate = sameFact(previous);
    const damped = previous ? null : sameKey.filter((row) => row.flow_state === 'damped' &&
      !row.superseded_by && !isTributaryExpired(row, nowMs)).sort(byRecency)[0];
    if (recorded && (recorded !== previous || !duplicate)) {
      const expired = !previous && recorded.flow_state === 'active' && !recorded.superseded_by &&
        isTributaryExpired(recorded, nowMs);
      return { result: { conflict: expired ? 'expired_operation' : 'stale_or_conflicting_operation' } };
    }

    if (damped && sameFact(damped)) {
      return { result: { conflict: 'fact_is_damped' } };
    }
    const replacementId = duplicate ? previous.id : id;
    // 临时例外（「今天破例加一次糖」）只是一次性事件：照常记一条，
    // 但绝不取代同 subject 的长期偏好，也不重开已截流的旧事实。
    const temporaryException = !duplicate && isTemporaryExceptionText(body);
    const replaced = temporaryException
      ? []
      : buildSupersedeUpdates(duplicate ? current.slice(1) : damped ? [damped] : current, replacementId, nowMs);
    const policyFields = setBy
      ? { decay_policy: policy, decay_policy_set_by: setBy, decay_policy_set_at: nowMs }
      : {};
    if (duplicate) {
      const decayUpgraded = Boolean(setBy && previous.decay_policy !== policy);
      const writeTurnKeys = new Set(previous.write_turn_keys ?? []);
      if (previous.op_id) writeTurnKeys.add(previous.op_id);
      const needsUpdate = !writeTurnKeys.has(receiptKey) || decayUpgraded || previous.fact_key === undefined;
      writeTurnKeys.add(receiptKey);
      const updates = needsUpdate
        ? [{ id: previous.id, fact_key: key, fact_text: body, op_id: opId, updated_at: nowMs,
          write_turn_keys: [...writeTurnKeys], ...(decayUpgraded ? policyFields : {}) }]
        : [];
      return { entries: [...updates, ...replaced], result: { saved: previous, duplicate: true, decayUpgraded } };
    }

    const entry = {
      id,
      conversation: conv,
      fact_key: key,
      fact_text: body,
      op_id: opId,
      write_turn_keys: [receiptKey],
      tags: extractMemoryTags(title, body),
      summary,
      quote: body.slice(0, 80),
      occurred_at: nowMs,
      occurred_date: new Date(nowMs).toISOString(),
      valid_from: nowMs,
      updated_at: nowMs,
      ...(replaced.length ? { supersedes: replaced.map((update) => update.id) } : {}),
      ...(!temporaryException && damped ? { reopens: damped.id } : {}),
      emotion_peak: 0.72,
      importance: 4,
      flow_state: 'active',
      decay_policy: policy,
      state_reason: 'write_memory_sync',
      ...policyFields,
    };
    return { entries: [entry, ...replaced], result: { saved: entry, duplicate: false, temporaryException } };
  }, { nowMs });

  if (result.conflict) {
    return { ok: false, synced: false, reason: result.conflict, op_id: opId };
  }
  const saved = rows.find((row) => row.id === result.saved.id) ?? result.saved;
  const receipt = {
    ok: true,
    synced: !result.duplicate,
    op_id: opId,
    id: saved.id,
    tags: saved.tags,
    decay_policy: saved.decay_policy,
    ...(normalizeSupersedeIds(saved.supersedes).length ? { supersedes: normalizeSupersedeIds(saved.supersedes) } : {}),
    ...(result.temporaryException ? { temporaryException: true } : {}),
    ...(result.duplicate ? { duplicate: true, reason: 'text_duplicate', matchedId: saved.id } : {}),
    ...(result.decayUpgraded ? { decayUpgraded: true } : {}),
  };
  const vecRes = await syncTributaryVector({
    root: rRoot,
    tributary: saved,
    embedFn,
    embedTimeoutMs,
    model,
    nowMs,
  });
  return {
    ...receipt,
    ...vecRes,
  };
}

const MEMORY_OPERATION = /^<!-- river-memory-op ([a-f0-9-]{36}) (slow|immune) -->$/;

/** 按 MEMORY.md 文件串行写入和同步。相同事实重试沿用该行的操作收据。 */
export function writeMemoryAndSyncRiver({
  file,
  line,
  subject,
  fact,
  opId: retryId,
  decayPolicy = 'slow',
  sync = syncWriteMemoryToRiver,
  ...options
}) {
  return enqueueWrite(file, async () => {
    let opId;
    let unchanged;
    let policy;
    let plan;
    let writtenLine;
    let saveOperation;
    try {
      const existing = await readFile(file, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const lines = existing.split('\n');
      const key = normalizeRiverFactKey(subject);
      const index = lines.findIndex((row) => row.startsWith('- ') && row.includes('｜') &&
        normalizeRiverFactKey(row.slice(2, row.indexOf('｜'))) === key);
      const storedFact = lines[index]?.slice(lines[index].indexOf('｜') + 1)
        .trimEnd().replace(/^\d{4}-\d{2}-\d{2} /, '').replace(/｜置信：[^｜]*$/, '');
      const sameFact = storedFact === fact;
      const marker = index >= 0 ? MEMORY_OPERATION.exec(lines[index + 1]?.trim()) : null;
      policy = sameFact && marker?.[2] === 'immune' ? 'immune' : decayPolicy;
      unchanged = sameFact && marker?.[2] === policy;
      if (retryId && (!unchanged || retryId !== marker?.[1])) {
        return { ok: false, op_id: retryId, syncStatus: 'stale_operation', retryable: false };
      }
      opId = unchanged ? marker[1] : randomUUID();
      writtenLine = unchanged ? lines[index].trimEnd() : line;
      plan = { action: index < 0 ? 'append' : 'update', index };
      saveOperation = (id) => {
        const currentText = (marker ? lines.filter((_, i) => i !== index + 1) : lines).join('\n');
        const annotatedLine = line + '\n<!-- river-memory-op ' + id + ' ' + policy + ' -->';
        return writeAtomicText(file, applyMemoryWrite(currentText, annotatedLine, plan));
      };
      if (!unchanged) await saveOperation(opId);
    } catch (error) {
      return { ok: false, syncStatus: 'not_started', reason: '记忆文件未提交（' + (error.code || 'IO_ERROR') + '）' };
    }

    const syncOperation = () => sync({
      ...options, subject, fact, opId, decayPolicy: policy,
      ...(policy === 'immune' ? { decayPolicySetBy: 'river-self' } : {}),
    });
    let riverSync;
    try {
      riverSync = await syncOperation();
      // 过期事实重新确认时生成新操作。明确指定旧 op_id 只会重试原操作。
      if (unchanged && !retryId && riverSync.reason === 'expired_operation') {
        const renewalId = randomUUID();
        await saveOperation(renewalId);
        opId = renewalId;
        unchanged = false;
        writtenLine = line;
        riverSync = await syncOperation();
      }
    } catch (error) {
      riverSync = { ok: false, synced: false, reason: error?.code || 'river_write_failed', op_id: opId };
    }

    const failed = !riverSync.ok;
    return {
      ok: !failed,
      wrote: writtenLine,
      memoryWritten: true,
      op_id: opId,
      syncStatus: failed ? 'failed' : riverSync.reason === 'river_not_active' ? 'inactive' : 'synced',
      degraded: failed || Boolean(riverSync.vectorPending),
      retryable: (failed && !['expired_operation', 'stale_or_conflicting_operation', 'fact_is_damped'].includes(riverSync.reason)) || Boolean(riverSync.vectorPending),
      ...(unchanged ? { unchanged: true } : { updated: plan.action === 'update' }),
      riverSync,
    };
  });
}

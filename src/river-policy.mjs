import { toMs } from './lib/time-anchor.mjs';

export function normalizeRiverFactKey(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

export function isTributaryExpired(tributary, nowMs = Date.now()) {
  const raw = tributary?.valid_to;
  if (raw === null || raw === undefined || raw === '') return false;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw).trim());
  return Number.isFinite(ms) && ms <= nowMs;
}

export function isActiveTributary(row, nowMs) {
  return row?.flow_state === 'active' && !row.superseded_by && !isTributaryExpired(row, nowMs);
}

/**
 * 临时例外措辞：一次性的破例不是长期变更，绝不能取代长期偏好/事实。
 * 三条写入路径（write-sync / ingest / judge）共用这一道硬护栏；
 * 误判的代价只是「这次不取代」（维持旧状态），远小于误杀长期偏好。
 */
export const TEMPORARY_EXCEPTION_CUE =
  /破例|就这一次|仅此一次|只此一次|这一次例外|这次例外|临时例外|例外一次|今天例外/;

export function isTemporaryExceptionText(text) {
  return TEMPORARY_EXCEPTION_CUE.test(String(text ?? ''));
}

/**
 * 取代标记的统一写法（原 write-sync 内联逻辑，抽出供 ingest 复用）：
 * 旧条目不删除，只标 valid_to + superseded_by，召回层据此拦截。
 */
export function buildSupersedeUpdates(rows, replacementId, nowMs) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    id: row.id,
    valid_to: nowMs,
    superseded_by: replacementId,
    updated_at: nowMs,
  }));
}

/**
 * supersedes 字段双读兼容：新写入统一为 string[]，历史数据里 write-sync
 * 曾写单个字符串。读取处一律经此归一为去重后的 id 数组。
 */
export function normalizeSupersedeIds(value) {
  const list = Array.isArray(value) ? value : (value ? [value] : []);
  return [...new Set(list.map((id) => String(id ?? '').trim()).filter(Boolean))];
}

function immuneLimit(raw, fallback) {
  const n = Number(raw);
  return raw != null && String(raw).trim() && Number.isSafeInteger(n) && n >= 0 ? n : fallback;
}

export function resolveImmuneLimits(env = process.env) {
  return {
    perConversation: immuneLimit(env.RIVER_IMMUNE_PER_CONVERSATION, 8),
    global: immuneLimit(env.RIVER_IMMUNE_GLOBAL, 32),
  };
}

export function enforceImmuneLimits(map, limits, nowMs) {
  const immune = [...map.values()].filter((row) => row.decay_policy === 'immune' && isActiveTributary(row, nowMs));
  const lastActiveAt = (row) => toMs(row.last_recalled_at) || toMs(row.occurred_at) || 0;
  immune.sort((a, b) => lastActiveAt(b) - lastActiveAt(a) || String(a.id).localeCompare(String(b.id)));

  const perConversation = new Map();
  let used = 0;
  let changed = false;
  for (const row of immune) {
    const count = perConversation.get(row.conversation) ?? 0;
    if (count < limits.perConversation && used < limits.global) {
      const factKey = normalizeRiverFactKey(row.fact_key || row.summary || row.quote || row.id);
      if (row.fact_key !== factKey) {
        map.set(row.id, { ...row, fact_key: factKey });
        changed = true;
      }
      perConversation.set(row.conversation, count + 1);
      used += 1;
    } else {
      changed = true;
      map.set(row.id, {
        ...row,
        decay_policy: 'slow',
        decay_policy_set_by: 'immune-capacity',
        decay_policy_set_at: nowMs,
        updated_at: Math.max(nowMs, toMs(row.updated_at) || 0),
      });
    }
  }
  return changed;
}

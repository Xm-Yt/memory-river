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

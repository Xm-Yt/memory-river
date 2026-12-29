/**
 * 记忆长河 V0.3 · 动静分离召回统计侧车模块 (river-recall-stats.mjs)
 *
 * 读写独立侧车文件 <riverRoot>/river-recall-stats.json（UTF-8 无 BOM 原子写入）：
 *   - 仅记录非 probe、且实际注入最终上下文的热支流 (trib-*) 与冷档案 (cold-*) ID；
 *   - 6 小时防抖：不足 6 小时仅刷新 last_recalled_at 与当天 recalled_days，不递增 recall_count；
 *   - 冷档案自然晋升信号：cold-* 在最近 14 天内跨 >= 2 个不同自然日，或累计 recall_count >= 3 时
 *     置 promotion_candidate = true（绝不自动写入 river-state.jsonl）。
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writeAtomicText } from './lib/atomic-text.mjs';

import { isTributaryDeleted, withDeletionLedgerLock } from './river-deletions.mjs';
import { enqueueWrite, resolveRiverRoot, waitForPendingWrite } from './river-store.mjs';

export const RECALL_STATS_FILENAME = 'river-recall-stats.json';
export const DEFAULT_DEBOUNCE_MS = 6 * 3600 * 1000;
export const PROMOTION_WINDOW_DAYS = 14;
export const PROMOTION_MIN_DISTINCT_DAYS = 2;
export const PROMOTION_MIN_RECALL_COUNT = 3;

export function resolveRecallStatsPath({ root, statsPath } = {}) {
  if (statsPath) return statsPath;
  return join(resolveRiverRoot(root), RECALL_STATS_FILENAME);
}

/** 格式化本地日历日 YYYY-MM-DD（供自然日去重与 14 天窗口判断）。 */
export function formatCalendarDay(ms = Date.now()) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function parseDayStartMs(dayStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr ?? '').trim());
  if (!m) return Number.NaN;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

async function readStatsFile(filePath) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid recall stats object');
  }
  return parsed;
}

/** 只读召回可以用空统计降级，写入必须保留读取失败的原文件。 */
export async function readRecallStats({ root, statsPath, waitForPending = false } = {}) {
  const filePath = resolveRecallStatsPath({ root, statsPath });
  try {
    // 保持下一轮衰减计算可见上一轮已排队的统计写入。
    if (waitForPending) await waitForPendingWrite(filePath);
    return await readStatsFile(filePath);
  } catch {
    return {};
  }
}

/** 计算某个 cold-* 条目在最近 14 天内命中了多少个不同自然日。 */
export function countRecentDistinctDays(recalledDays = [], nowMs = Date.now(), windowDays = PROMOTION_WINDOW_DAYS) {
  const todayStart = parseDayStartMs(formatCalendarDay(nowMs));
  if (!Number.isFinite(todayStart)) return 0;
  const cutoff = todayStart - (windowDays - 1) * 86_400_000;
  const unique = new Set();
  for (const dayStr of Array.isArray(recalledDays) ? recalledDays : []) {
    const ms = parseDayStartMs(dayStr);
    if (Number.isFinite(ms) && ms >= cutoff && ms <= todayStart + 86_400_000) {
      unique.add(String(dayStr).trim());
    }
  }
  return unique.size;
}

/**
 * 原子记录本次实际注入上下文的条目召回统计。
 * 调用方必须保证：仅在 !probe 且实际注入最终上下文时调用。
 */
export async function recordRecalls({
  root,
  statsPath,
  ids = [],
  sources,
  deletionRoot,
  nowMs = Date.now(),
  debounceMs = DEFAULT_DEBOUNCE_MS,
  phase = 'delivered',
} = {}) {
  if (phase !== 'presented' && phase !== 'delivered') throw new RangeError('Invalid river recall phase');
  const cleanSources = Array.isArray(sources) ? sources : null;
  const cleanIds = [...new Set(
    (cleanSources ? cleanSources.map((source) => source?.id) : Array.isArray(ids) ? ids : [ids])
      .map((x) => String(x ?? '').trim())
      .filter(Boolean),
  )];
  if (cleanIds.length === 0) {
    return { ok: true, updated: [], skipped: 'empty_ids' };
  }

  const filePath = resolve(resolveRecallStatsPath({ root, statsPath }));
  const write = async (visibleIds) => {
    const stats = await readStatsFile(filePath);
    const nowIso = new Date(nowMs).toISOString();
    const today = formatCalendarDay(nowMs);
    const updated = [];

    for (const id of visibleIds) {
      const prev = stats[id] && typeof stats[id] === 'object' ? stats[id] : null;
      if (phase === 'presented') {
        if (Date.parse(prev?.last_presented_at ?? '') >= nowMs) continue;
        stats[id] = { ...prev, last_presented_at: nowIso };
        updated.push({ id, phase });
        continue;
      }
      const prevAtMs = Date.parse(prev?.last_delivered_at ?? prev?.last_recalled_at ?? '');
      if (prevAtMs >= nowMs) continue;
      const withinDebounce =
        Number.isFinite(prevAtMs) &&
        nowMs >= prevAtMs &&
        nowMs - prevAtMs < debounceMs;

      const prevCount = Math.max(0, Math.floor(Number(prev?.recall_count ?? 0) || 0));
      const nextCount = withinDebounce ? Math.max(1, prevCount) : prevCount + 1;

      const daySet = new Set(
        Array.isArray(prev?.recalled_days)
          ? prev.recalled_days.map((d) => String(d ?? '').trim()).filter(Boolean)
          : [],
      );
      daySet.add(today);
      const recalledDays = [...daySet].sort();

      let promotionCandidate = Boolean(prev?.promotion_candidate);
      if (id.startsWith('cold-')) {
        const recentDays = countRecentDistinctDays(recalledDays, nowMs);
        if (recentDays >= PROMOTION_MIN_DISTINCT_DAYS || nextCount >= PROMOTION_MIN_RECALL_COUNT) {
          promotionCandidate = true;
        }
      } else {
        promotionCandidate = false;
      }

      stats[id] = {
        ...prev,
        recall_count: nextCount,
        last_recalled_at: nowIso,
        last_delivered_at: nowIso,
        recalled_days: recalledDays,
        promotion_candidate: promotionCandidate,
      };
      updated.push({
        id,
        recall_count: nextCount,
        debounced: withinDebounce,
        promotion_candidate: promotionCandidate,
      });
    }

    if (updated.length) {
      await writeAtomicText(filePath, JSON.stringify(stats, null, 2) + '\n', { createParent: false });
    }
    return { ok: true, filePath, updated };
  };

  // Register synchronously on the file queue. Acquire the deletion governance
  // lock only after this operation reaches the front of that queue.
  return enqueueWrite(filePath, () => {
    if (!cleanSources) return write(cleanIds);
    const lockRoot = deletionRoot ?? root;
    return withDeletionLedgerLock({ root: lockRoot, readOnly: true }, (index) => {
      const visible = new Set(
        cleanSources
          .filter((source) => {
            const conv = String(source?.conversation ?? '').trim();
            return Boolean(conv) && !isTributaryDeleted(index, source, { conversation: conv });
          })
          .map((source) => String(source.id).trim()),
      );
      const visibleIds = cleanIds.filter((id) => visible.has(id));
      return visibleIds.length ? write(visibleIds) : { ok: true, filePath, updated: [] };
    });
  }, { createParent: false }).catch((error) => {
    // A queued stats write may outlive its River directory.
    if (error.code === 'ENOENT') return { ok: true, filePath, updated: [], skipped: 'missing_directory' };
    throw error;
  });
}

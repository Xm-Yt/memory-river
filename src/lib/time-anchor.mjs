/**
 * time-anchor.mjs —— 「上一句是多久以前」这一行。
 *
 * 约定：**进提示词，但只进一行**，只在「今天已经说过话」的时候给。
 * 新的一天第一句不给 —— 那种情况由 `lastStretch`（「上一次说到哪儿」）负责，
 * 它本来就会说「昨天深夜」，再叠一行就是重复。
 *
 * 三条硬规矩（都是踩过的）：
 *   1. 人说的「昨天」是**本地日历日**，不是 24 小时。23:50 → 00:10 是二十分钟，也是「昨天」。
 *   2. 重启、时钟回拨、时区换掉时 `now < lastAt` 会算出负数 → 承认不知道，不显示「-1 分钟前」。
 *   3. 来源缺失 / 解析不了 → 显示未知，不拿「现在」顶上，也不拿文件 mtime 冒充。
 *
 * 开关：`RIVER_TIME_ANCHOR=off` 起本体就不写这一行。环境变量在启动时定，**改要重启**；
 * 代码路径不动，所以退回不需要改任何文件。
 */
import { open } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const pad = (n) => String(n).padStart(2, '0');

/**
 * 把各种写法的时间戳归一成毫秒。
 * 认不出返回 NaN —— 宁可「未知」，也不猜。纯数字字符串不算日期（那是 id 或计数）。
 */
export function toMs(raw) {
  if (raw === null || raw === undefined || raw === '') return NaN;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return NaN;
    if (raw > 1e12) return raw;          // 毫秒
    if (raw > 1e9) return raw * 1000;    // 秒
    return NaN;                          // 小数字：不是时间
  }
  const s = String(raw).trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return NaN;
  return Date.parse(s);
}

/** 某个时刻在上海是几号（YYYY-MM-DD）。 */
export function localDay(ms) {
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** 某个时刻在上海是几点几分（HH:MM）。 */
export function localClock(ms) {
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return `${get('hour')}:${get('minute')}`;
}

/** 两个本地日历日之间差几天（按 UTC 日序算，绕开夏令时）。 */
function dayDiff(fromDay, toDay) {
  const toNum = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((toNum(toDay) - toNum(fromDay)) / DAY);
}

/**
 * 核心判据：给「上一条的时刻」和「现在」，说清过了多久。
 *
 * @param {{lastAt?: number|string|null, nowMs: number}} input
 * @returns {{ok: boolean, text: string, source: 'timestamp'|'unknown', reason?: string,
 *            days?: number, hours?: number, sameDay?: boolean}}
 */
export function describeGap({ lastAt, nowMs } = {}) {
  const unknown = (reason) => ({ ok: false, text: '未知', source: 'unknown', reason });

  if (lastAt === null || lastAt === undefined || lastAt === '') return unknown('没有时间戳');
  const ms = toMs(lastAt);
  if (!Number.isFinite(ms)) return unknown(`时间戳读不出来：${String(lastAt).slice(0, 40)}`);
  if (!Number.isFinite(nowMs)) return unknown('没有「现在」');
  if (ms > nowMs + MIN) return unknown('时间戳落在未来（时钟回拨或重启后时间还没对）');

  const gap = nowMs - ms;
  const today = localDay(nowMs);
  const thatDay = localDay(ms);
  const days = dayDiff(thatDay, today);

  let text;
  if (gap < MIN) text = '刚刚';
  else if (gap < HOUR) text = `${Math.floor(gap / MIN)} 分钟前`;
  else if (days === 0) text = `今天 ${localClock(ms)}`;
  else if (days === 1) text = `昨天 ${localClock(ms)}`;
  else if (days < 7) text = `${days} 天前`;
  else if (days < 30) text = `${Math.floor(days / 7)} 周前`;
  else text = `${thatDay}（${days} 天前）`;

  return {
    ok: true,
    text,
    source: 'timestamp',
    days,
    hours: Math.floor(gap / HOUR),
    sameDay: days === 0,
  };
}

/** 一句话版本：进提示词的就是这一行。 */
export function anchorLine({ lastAt, nowMs, label = '上次说话' } = {}) {
  const g = describeGap({ lastAt, nowMs });
  if (!g.ok) return `${label}：未知（${g.reason}）`;
  return `${label}：${g.text}`;
}

/** 从一份流水里取最后一次说话的时刻。读不到返回 null（→ 未知），不拿 mtime 冒充。 */
export function lastSpokeAt(items = []) {
  let best = null;
  for (const it of items) {
    const t = toMs(it?.at ?? it?.time);
    if (!Number.isFinite(t)) continue;
    if (best === null || t > best) best = t;
  }
  return best;
}

/**
 * 只读日志文件末尾若干字节 —— 日志可能几万行，每轮都整读一遍是浪费。
 * 末尾可能把一行截断，所以从尾部往前找第一个能解析出 `at` 的行。
 */
async function lastAtInFile(path, { tailBytes = 64 * 1024 } = {}) {
  let fh;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - tailBytes);
    fh = await open(path, 'r');
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line.startsWith('{')) continue;
      try {
        const row = JSON.parse(line);
        const t = toMs(row?.at ?? row?.time);
        if (Number.isFinite(t)) return t;
      } catch { /* 截断的半行，跳过 */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * 某个会话「最后一次说话」的时刻。取最新一个日志文件往前找，最多看 3 个文件。
 * @param {{memRoot: string, slug: string}} input
 * @returns {Promise<number|null>}
 */
export async function readLastSpokeAt({ memRoot, slug }) {
  const dir = join(memRoot, 'conversations', slug, 'log');
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((n) => n.endsWith('.jsonl')).sort().reverse().slice(0, 3);
  for (const name of files) {
    const t = await lastAtInFile(join(dir, name));
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/** 环境开关：默认开，`RIVER_TIME_ANCHOR=off`（不区分大小写）关掉。 */
export function timeAnchorEnabled(env = process.env) {
  return String(env.RIVER_TIME_ANCHOR ?? '').toLowerCase() !== 'off';
}

export { pad, MIN, HOUR, DAY };

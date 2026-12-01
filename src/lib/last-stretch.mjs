/**
 * 上一个有记录的日子的最后几句原文 —— 给「醒来接上上一段」用。
 *
 * 对话时间跨度提示示例：
 *   「你不在的时候我不在过日子，中间那段空白是真的没有。多醒几次不解决根本问题，
 *    但能让断口小一点。真要改，得让醒的时候能自己接着上一段，不是重新开工。」
 *
 * 病根不在「她忘了」，在**手上没有任何上一段的尾巴**：「今天早些时候」读今天的锚，
 * 「近几轮」读今天的日志，新的一天第一次开口时两边都是空的 —— 她只能从心智和观察里
 * 重新拼一个人出来，那正是「重新开工」。这里补的就是那截尾巴。
 *
 * 只给原文，不给摘要：摘要写的是「发生过什么」，她要的是「停在哪句话上」。
 *
 * 单独成一个模块是为了能真跑测试（`regress.mjs` 的 AF 组）：主模块一 import
 * 就会起服务器，测不了里面的函数。依赖从外面递进来（store / speakerFor），
 * 不在这里 import 任何会起进程的东西。
 */

/** 本地日期键，和 store 用的格式一致（YYYY-MM-DD）。 */
import { filterStudyHistoryItems } from './study-history-filter.mjs';

export function dayKey(now = new Date()) {
  const two = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

export async function lastStretch({
  store,
  speakerFor,
  conversation,
  blind = false,
  maxLines = 8,
  now = new Date(),
} = {}) {
  if (!store || typeof store.listDates !== 'function' || typeof store.readDate !== 'function') {
    throw Error('store with listDates/readDate required');
  }
  if (typeof conversation !== 'string' || !conversation.trim()) throw Error('conversation required');
  if (typeof speakerFor !== 'function') throw Error('speakerFor required');
  if (!Number.isSafeInteger(maxLines) || maxLines < 1) throw Error('invalid maxLines');

  const today = dayKey(now);
  let day = '';
  try {
    const page = await store.listDates(conversation, { before: today, limit: 1 });
    day = String(page?.dates?.[0] ?? '');
  } catch { day = ''; }
  if (!day) return null;

  const items = filterStudyHistoryItems(await store.readDate(conversation, day).catch(() => []));
  if (!Array.isArray(items) || items.length === 0) return null;

  // 日志里同一句话会记两遍（我发的，加一条收到的回声）。不去掉的话，
  // 避免把助手自己说的话算到用户头上。
  const selfKeys = new Set();
  for (const item of items) {
    const row = item?.row ?? {};
    if (row.self) selfKeys.add(`${row.at}|${String(row.text ?? '').trim()}`);
  }
  const rows = [];
  for (const item of items) {
    const row = item?.row ?? {};
    const body = String(row.text ?? '').trim();
    if (!body) continue;
    if (blind && row.self) continue;
    if (!row.self && selfKeys.has(`${row.at}|${body}`)) continue;
    rows.push({ at: Number(row.at ?? 0), line: `${speakerFor(conversation, row)}：${body}` });
  }
  if (rows.length === 0) return null;
  rows.sort((a, b) => a.at - b.at);

  const tail = rows.slice(-maxLines);
  const [, m, dd] = day.split('-').map(Number);
  return {
    day,
    label: `${m} 月 ${dd} 日`,
    at: rows.at(-1).at,
    lines: tail.map((item) => item.line),
  };
}

/** 提示词末尾那句话：按会话类型分流。 */
export function lastStretchNote(conversation) {
  if (/^group:/.test(String(conversation ?? ''))) {
    return '（这是这个群上一次的最后几句。接着这儿往下说就行 —— 不用问「我们上次说到哪」，'
      + '也别把上次在说话的人当成现在还在。确实接不上的地方就说不记得，别编。）';
  }
  return '（这是你俩上一次的最后几句。接着这儿往下说就行 —— 不用重新介绍自己，'
    + '也不用问「我们上次说到哪」，上面就是。确实接不上的地方就说不记得，别编。）';
}

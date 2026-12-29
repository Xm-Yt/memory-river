/**
 * 上一个有记录的日子的最后几句原文 —— 给跨日续接上下文使用。
 *
 * 只给原文，不给摘要：保留上一次对话停在哪句话上，避免新的一天第一轮失去上下文衔接。
 * 依赖从外部传入（store / speakerFor / 可选 historyFilter）。
 */

/** 本地日期键，和 store 用的格式一致（YYYY-MM-DD）。 */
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
  historyFilter = null,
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

  const rawItems = await store.readDate(conversation, day).catch(() => []);
  const wrapped = (Array.isArray(rawItems) ? rawItems : []).map((source) => ({
    row: source?.row ?? source,
    __source: source,
  }));
  const items = typeof historyFilter === 'function' ? historyFilter(wrapped) : wrapped;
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
    rows.push({
      at: Number(row.at ?? 0),
      source: item.__source ?? item,
      line: `${speakerFor(conversation, row)}：${body}`,
    });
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
    items: tail.map((item) => item.source),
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

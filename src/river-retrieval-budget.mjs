// 整条检索链共享的时间预算（一次 composeRiver 里，语义检索、重排、冷档案都从这里取）。
//
// 2026-11-23 从 600 提到 1100。600 是死锁出来的数：语义检索自己的默认超时 300ms、
// 重排默认 600ms，加起来 900ms 已经超过总预算，于是重排几乎每轮都在「时间已用光」
// 的状态下开跑，`cap()` 只给它剩几十毫秒 —— 结果是被判超时、退回重排前的结果；
// 而冷档案那一关更直接，`hasTime()` 早就不成立，永远 skip。也就是说重排和冷档案
// 这两条路一直在跑，但从没真正生效过。1100 刚好让 300+600 跑完还留一点给冷档案。
const DEFAULT_RETRIEVAL_MS = 1100;
const MIN_OPTIONAL_MS = 30;

function parseBudgetMs(value) {
  if (value == null || !String(value).trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function createRiverRetrievalBudget(ms) {
  // Invalid and blank values both fall through to the next configured budget.
  const limitMs = parseBudgetMs(ms)
    ?? parseBudgetMs(process.env.RIVER_RETRIEVAL_DEADLINE_MS)
    ?? parseBudgetMs(process.env.RIVER_RETRIEVAL_BUDGET_MS)
    ?? DEFAULT_RETRIEVAL_MS;
  const startedAt = performance.now();
  const remaining = () => Math.max(0, limitMs - (performance.now() - startedAt));

  async function run(work, fallback) {
    const left = remaining();
    if (!left) return fallback;
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(work).then((result) => remaining() > 0 ? result : fallback),
        new Promise((done) => { timer = setTimeout(done, Math.ceil(left), fallback); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    limitMs, remaining, run,
    hasTime: () => remaining() >= MIN_OPTIONAL_MS,
    cap: (ms) => Math.max(1, Math.min(ms, Math.floor(remaining()))),
  };
}

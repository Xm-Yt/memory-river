/**
 * vectors.mjs —— 按意思找。
 *
 * 现在的检索是字面比：「声音」翻不出「音色」那条，得靠手写近义词表补丁。
 * 人不是这么说话的，那张表永远补不全。
 *
 * 这里把每句话变成一串数字（向量），意思近的数字也近。查的时候拿句子的向量
 * 跟库里的硬算余弦相似度 —— 几千条乘几百维，毫秒级，用不着数据库。
 *
 * 模型在本地跑（onnx），不联网、不花钱。第一次跑会下一回模型，之后都在盘上。
 *
 * 存储分两半：向量存二进制（Float32 连着排），文字和出处存 json。
 * 早先全塞进一个 json，两千五百条就 26 MB —— 每个小数平均写 18 个字符，
 * 而真正要的只有 4 个字节。存成二进制是 5 MB，读也快。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export function createRetryableExtractor(load) {
  let pending = null;
  return function getExtractor() {
    if (!pending) {
      pending = Promise.resolve().then(load).catch((error) => {
        pending = null;
        throw error;
      });
    }
    return pending;
  };
}

/** 懒加载：没用到向量就不加载模型，省内存。 */
const getExtractor = createRetryableExtractor(async () => {
  const { pipeline, env } = await import('@huggingface/transformers');
  if (process.env.RIVER_HF_REMOTE_HOST) {
    env.remoteHost = process.env.RIVER_HF_REMOTE_HOST;
  }
  env.allowLocalModels = true;
  const embedModel = process.env.RIVER_EMBED_MODEL || 'Xenova/bge-small-zh-v1.5';
  return pipeline('feature-extraction', embedModel, { dtype: 'fp32' });
});

function makeAbortError(reason) {
  const err = new Error(String(reason?.message ?? reason ?? 'embed_aborted'));
  err.name = 'AbortError';
  return err;
}

export function createBoundedEmbedder(
  runEmbed,
  {
    maxConcurrency,
    maxQueue,
  } = {},
) {
  const explicitMaxConcurrency = maxConcurrency !== undefined
    ? Math.max(1, Math.round(Number(maxConcurrency) || 2))
    : null;
  const explicitMaxQueue = maxQueue !== undefined
    ? Math.max(1, Math.round(Number(maxQueue) || 16))
    : null;
  const resolveMaxConcurrency = () => explicitMaxConcurrency
    ?? Math.max(1, Math.round(Number(process.env.RIVER_EMBED_MAX_CONCURRENCY) || 2));
  const resolveMaxQueue = () => explicitMaxQueue
    ?? Math.max(1, Math.round(Number(process.env.RIVER_EMBED_MAX_QUEUE) || 16));

  let active = 0;
  const queue = [];

  function pruneAborted() {
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const item = queue[i];
      if (item.signal?.aborted) {
        queue.splice(i, 1);
        item.detach();
        item.reject(makeAbortError(item.signal.reason));
      }
    }
  }

  function drainQueue() {
    const limit = resolveMaxConcurrency();
    while (active < limit && queue.length > 0) {
      const item = queue.shift();
      item.detach();
      if (item.signal?.aborted) {
        item.reject(makeAbortError(item.signal.reason));
        continue;
      }
      active += 1;
      item.resolve();
    }
  }

  async function acquire(signal) {
    if (signal?.aborted) throw makeAbortError(signal.reason);
    if (active < resolveMaxConcurrency()) {
      active += 1;
      return;
    }
    pruneAborted();
    if (queue.length >= resolveMaxQueue()) {
      const err = new Error('embed_queue_overflow');
      err.code = 'EMBED_QUEUE_OVERFLOW';
      throw err;
    }
    await new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        signal,
        detach: () => {},
      };
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          entry.detach();
          reject(makeAbortError(signal.reason));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.detach = () => {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        };
      }
      queue.push(entry);
    });
  }

  async function boundedEmbed(text, { signal = null } = {}) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 512);
    if (!clean) return null;
    if (signal?.aborted) throw makeAbortError(signal.reason);
    await acquire(signal);
    try {
      if (signal?.aborted) throw makeAbortError(signal.reason);
      return await runEmbed(clean, { signal });
    } finally {
      active -= 1;
      drainQueue();
    }
  }

  boundedEmbed.stats = () => ({
    active,
    queued: queue.length,
    maxConcurrency: resolveMaxConcurrency(),
    maxQueue: resolveMaxQueue(),
  });
  return boundedEmbed;
}

const defaultBoundedEmbed = createBoundedEmbedder(async (clean, { signal } = {}) => {
  if (signal?.aborted) throw makeAbortError(signal.reason);
  const pipe = await getExtractor();
  if (signal?.aborted) throw makeAbortError(signal.reason);
  const out = await pipe(clean, { pooling: 'mean', normalize: true });
  return Array.from(out.data);
});

/** 一句话 → 向量（已归一化，算相似度时点乘即可；支持并发/排队限流与 AbortSignal 取消）。 */
export async function embed(text, options = {}) {
  return defaultBoundedEmbed(text, options);
}

/** 余弦相似度。两边都归一化过，点乘就是余弦。 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i += 1) s += a[i] * b[i];
  return s;
}

/**
 * 库：一个二进制矩阵加一个说明文件。
 *
 * 为什么不建索引：几千条暴力算就够快，索引是给几十万条准备的。
 * 真到几十万条那天再换，现在建索引是提前给自己找麻烦。
 */
export class VectorStore {
  constructor(dir) {
    this.dir = dir;
    this.binPath = `${dir}/vectors.bin`;
    this.metaPath = `${dir}/vectors.meta.json`;
    this.items = [];      // [{key, text, vec, extra}]
    this.byKey = new Map();
    this.dim = 0;
    this.dirty = false;
    this.pending = 0;     // 还没落盘的新条目数
  }

  async load() {
    try {
      const meta = JSON.parse(await readFile(this.metaPath, 'utf8'));
      const buf = await readFile(this.binPath);
      const dim = meta.dim ?? 0;
      const rows = meta.items ?? [];
      if (!dim || buf.length !== rows.length * dim * 4) throw new Error('二进制和说明对不上，重建');
      const flat = new Float32Array(buf.buffer, buf.byteOffset, rows.length * dim);
      this.dim = dim;
      this.items = rows.map((r, i) => ({ ...r, vec: flat.subarray(i * dim, (i + 1) * dim) }));
      this.byKey = new Map(this.items.map((it) => [it.key, it]));
    } catch {
      this.items = [];
      this.byKey = new Map();
      this.dim = 0;
    }
    return this;
  }

  /** 加一条，或者更新已有的那条。key 相同就算同一条。 */
  async upsert(key, text, vec, extra = {}) {
    if (!this.dim) this.dim = vec.length;
    if (vec.length !== this.dim) return;   // 维度变了说明换了模型，这条先不收
    const item = { key, text, vec: Float32Array.from(vec), ...extra };
    const old = this.byKey.get(key);
    if (old) {
      Object.assign(old, item);
    } else {
      this.items.push(item);
      this.byKey.set(key, item);
    }
    this.dirty = true;
    this.pending += 1;
  }

  has(key) { return this.byKey.has(key); }
  get size() { return this.items.length; }

  /** 删掉不在名单里的条目 —— 文字改过、文件删了，旧向量就成了孤儿。 */
  prune(alive) {
    const before = this.items.length;
    this.items = this.items.filter((it) => alive.has(it.key));
    if (this.items.length !== before) {
      this.byKey = new Map(this.items.map((it) => [it.key, it]));
      this.dirty = true;
      this.pending += before - this.items.length;
    }
    return before - this.items.length;
  }

  /**
   * 只在一个文件范围里清孤儿（2026-11-05 加）。
   *
   * `prune` 要求「能看见整个库」才敢用，可开机的池子只有一个会话 —— 拿它当生死名单，
   * desktop 那一万多行会被整片删掉（2026-11-01 的 907 条就是这么没的）。
   * 这里换成「只清我这次从头读完的那个文件」，别的文件一条不碰：
   * 看不见的永远不动，读全了的才清。判断规则（谁活着）由调用方给，本方法只管删。
   */
  pruneScoped(scope, alive) {
    const prefix = String(scope ?? '');
    const live = alive instanceof Set ? alive : new Set(alive ?? []);
    const before = this.items.length;
    this.items = this.items.filter(
      (it) => !String(it.file ?? '').startsWith(prefix) || live.has(it.key),
    );
    const removed = before - this.items.length;
    if (removed > 0) {
      this.byKey = new Map(this.items.map((it) => [it.key, it]));
      this.dirty = true;
      this.pending += removed;
    }
    return removed;
  }

  /** 查最像的几条。 */
  search(queryVec, k = 12, filter = null) {
    if (!queryVec) return [];
    const hits = [];
    for (const it of this.items) {
      if (filter && !filter(it)) continue;
      const s = cosine(queryVec, it.vec);
      if (s > 0) hits.push({ ...it, score: s });
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, k);
  }

  /**
   * 落盘。每攒够一批才写一次 —— 26 MB 的老格式写一次要好几秒，
   * 现在 5 MB，但一条一写还是亏。
   */
  async save(force = false) {
    if (!this.dirty) return;
    if (!force && this.pending < 50) return;
    this.dirty = false;
    this.pending = 0;
    await mkdir(dirname(this.binPath), { recursive: true });
    const dim = this.dim;
    const flat = new Float32Array(this.items.length * dim);
    this.items.forEach((it, i) => flat.set(it.vec, i * dim));
    await writeFile(this.binPath, Buffer.from(flat.buffer, flat.byteOffset, flat.byteLength));
    await writeFile(this.metaPath, JSON.stringify({
      model: 'Xenova/bge-small-zh-v1.5',
      dim,
      items: this.items.map(({ key, text, file, line, extra }) => ({ key, text, file, line, extra })),
    }), 'utf8');
  }
}

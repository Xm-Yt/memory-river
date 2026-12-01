import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const CARD_INDEX_VERSION = 1;

function clean(value = '') {
  return String(value).replace(/\s+/g, ' ').trim();
}

function oneLine(value = '', max = 120) {
  return clean(value).slice(0, max);
}

function unquote(value = '') {
  return clean(value).replace(/^[「“"']|[」”"']$/g, '');
}

function relativePath(root, file) {
  const normalizedRoot = String(root).replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedFile = String(file).replace(/\\/g, '/');
  return normalizedFile.startsWith(`${normalizedRoot}/`)
    ? normalizedFile.slice(normalizedRoot.length + 1)
    : normalizedFile;
}

function parseCard(text, file, root) {
  const sourceText = String(text ?? '');
  const title = oneLine(sourceText.match(/^#\s+(.+)$/m)?.[1] || basename(file, '.md'), 140);
  const sourceUrl = oneLine(sourceText.match(/^- 来源：(.+)$/m)?.[1] || '', 500);
  const learnedAt = oneLine(sourceText.match(/^- 抓到时间：(.+)$/m)?.[1] || '', 80);
  const session = oneLine(sourceText.match(/^- 学习会话：(.+)$/m)?.[1] || '', 120);
  const chars = Number(sourceText.match(/^- 正文长度：(\d+)/m)?.[1] || 0);
  const quoteText = oneLine(sourceText.match(/^- 引文核对：(.+)$/m)?.[1] || '', 40);
  const explicitQuality = oneLine(sourceText.match(/^- 质量：(.+)$/m)?.[1] || '', 40);
  // 旧卡的“引文核对：是”只能证明当时机器找到了某一段六个字，
  // 不能证明整张卡已按新口径复核。新卡带显式 quality，旧卡一律不升级。
  const declaredTruncated = /正文中间被砍掉了|后面还有\s*\d+\s*字没贴进来|只带了前面这一段/.test(sourceText);
  const quality = explicitQuality
    || (declaredTruncated ? 'partial' : quoteText === '否' ? 'quote_mismatch' : 'legacy_unverified');
  const reply = sourceText.match(/## 她读完后的原话\s*\n+([\s\S]*?)(?:\n+## |\s*$)/)?.[1] || '';
  const firstReplyLine = reply.split('\n').map((line) => line.replace(/^>\s*/, '').trim()).find(Boolean) || '';
  // 不是每张卡都有能一眼看懂的一句话。优先用卡片自己的标题；标题只是
  // 泛泛的站名时，才取感想首句，并只留很短一段。
  const gist = title.length >= 6 && !/^(网页资料|未知|untitled)$/i.test(title)
    ? ''
    : oneLine(unquote(firstReplyLine), 48);
  let host = '';
  try { host = new URL(sourceUrl).hostname.replace(/^www\./, ''); } catch { /* file URL */ }
  const key = sourceUrl
    ? `url:${sourceUrl}`
    : `file:${relativePath(root, file)}`;
  return {
    version: CARD_INDEX_VERSION,
    id: createHash('sha1').update(key).digest('hex').slice(0, 16),
    title,
    sourceUrl,
    host,
    path: relativePath(root, file),
    learnedAt,
    session,
    chars,
    quoteCheck: quoteText || 'unknown',
    quality,
    gist,
  };
}

export function cardIndexPath(knowledgeDir) {
  return join(dirname(knowledgeDir), 'card-index.jsonl');
}

export async function rebuildCardIndex({ data, knowledgeDir }) {
  if (!data || !knowledgeDir) throw new Error('card index needs data and knowledgeDir');
  await mkdir(knowledgeDir, { recursive: true });
  const names = (await readdir(knowledgeDir))
    .filter((name) => name.toLowerCase().endsWith('.md'))
    .sort();
  const rows = [];
  for (const name of names) {
    const file = join(knowledgeDir, name);
    try {
      rows.push(parseCard(await readFile(file, 'utf8'), file, data));
    } catch { /* 单张坏卡不拖垮整个目录 */ }
  }
  rows.sort((a, b) => String(b.learnedAt).localeCompare(String(a.learnedAt)));
  const target = cardIndexPath(knowledgeDir);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(temp, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  await rename(temp, target).catch(async (error) => {
    await unlink(temp).catch(() => {});
    throw error;
  });
  return rows;
}

export async function readCardIndex({ knowledgeDir }) {
  const file = cardIndexPath(knowledgeDir);
  let rows = [];
  try {
    const text = await readFile(file, 'utf8');
    rows = text.split('\n').filter(Boolean).flatMap((line) => {
      try {
        const row = JSON.parse(line);
        return row?.title && row?.path ? [row] : [];
      } catch {
        return [];
      }
    });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return rows;
}

export async function renderKnowledgePointers({
  rows = [],
  query = '',
  limit = 6,
  maxChars = 1400,
  recentFallback = 3,
} = {}) {
  if (!Array.isArray(rows) || !rows.length) return { rows: [], text: '' };
  const queryTerms = terms(query);
  const ranked = rows
    .map((row, index) => ({ row, index, score: relevance(row, queryTerms) }))
    .sort((a, b) => (b.score - a.score) || (a.index - b.index));
  const selected = ranked.filter((item) => item.score > 0).slice(0, limit);
  // 没有相关命中时仍给最近几张：学习内容需要有机会被发现，但不能把全库常驻。
  if (!selected.length) selected.push(...ranked.slice(0, Math.min(recentFallback, limit)));
  const lines = [];
  let used = 0;
  for (const { row } of selected) {
    const quality = row.quality === 'verified' ? '已核对'
      : row.quality === 'legacy_unverified' ? '旧卡未复核'
        : row.quality;
    // 日期只留到天，指针不平铺完整 ISO 时间、URL 和长摘要；
    // 命中后再按路径读原文。这样最近的卡片才有机会进入有限预算。
    const day = String(row.learnedAt || '').slice(0, 10) || '时间未知';
    const file = String(row.path || '').split('/').pop() || row.path;
    const line = `- [${quality}] ${row.title}｜${day}｜${file}${row.gist ? `｜${row.gist}` : ''}`;
    if (lines.length && used + line.length > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return { rows: selected.map((item) => item.row), text: lines.join('\n') };
}

function terms(text) {
  const cleanText = clean(text).toLowerCase();
  const latin = cleanText.match(/[a-z0-9][a-z0-9._-]{2,}/g) || [];
  const chinese = cleanText.match(/[\u3400-\u9fff]{2,}/g) || [];
  const grams = [];
  for (const run of chinese) {
    for (let i = 0; i <= run.length - 2 && grams.length < 80; i += 1) {
      grams.push(run.slice(i, i + 2));
    }
  }
  return [...new Set([...latin, ...grams])].slice(0, 100);
}

function relevance(row, queryTerms) {
  if (!queryTerms.length) return 0;
  const hay = clean(`${row.title} ${row.gist} ${row.host} ${row.sourceUrl}`).toLowerCase();
  let score = 0;
  for (const term of queryTerms) {
    if (hay.includes(term)) score += Math.min(6, term.length);
  }
  return score;
}

export async function loadKnowledgePointers({
  knowledgeDir,
  query = '',
  limit = 6,
  maxChars = 1400,
}) {
  const rows = await readCardIndex({ knowledgeDir });
  return renderKnowledgePointers({ rows, query, limit, maxChars });
}

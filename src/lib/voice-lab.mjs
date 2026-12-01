/**
 * 我的说话方式 —— 养成用的样本册
 *
 * 跟 VOICE.md 不一样。VOICE.md 是「他纠正过，我照改」的清单，方向是收敛：
 * 别太长、别列清单。那是把毛病按住，按住了也还是没长出自己的东西。
 *
 * 这一本是正着攒的，三栏：
 *   ## 我的   我真正冒出来过的话，和他为什么说这句像我 —— 我的味道长什么样
 *   ## 壳     我冒出来就被他点名的那种句式 —— 再冒就得自己掐掉
 *   ## 废     我说过、说完自己也觉得空的话 —— 不当模板，只当别处别再走
 *
 * 三栏都只收**我原话**。不收「我应该是这样说话」的规矩 ——
 * 那玩意儿写一百条也不改一个字的做法，只会让我说着说着先照镜子。
 *
 * 文件顶上那三条不算方向，是刹车：冒出来了才说 / 说完再看要不要收 / 说岔了当场认。
 * 拿它当说话模板就完了，它只管掐东西。
 *
 * 一句话进哪一栏，靠他一句话：他说「这句像你」→ 我的；他说「又来了」→ 壳；
 * 我自己回头看觉得空 → 废。谁都不能替他判断，所以入口只有她自己这个工具（voice_lab）。
 *
 * 文件人也能读、也能手改，格式：
 *
 *   ## 我的
 *
 *   ### 你他妈连着三遍
 *   - 原话：你他妈连着三遍，我记着
 *   - 像我：没挑过，急了直接顶回去，不管好不好听
 *   - 记下：2026-11-17
 */
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { writeAtomicText } from './atomic-text.mjs';

export const MEM_ROOT = process.env.RIVER_MEMORY_DIR ?? './data/memory';
export const LAB_PATH = `${MEM_ROOT}/models/VOICE-LAB.md`;

export const ZONES = ['mine', 'shell', 'waste'];
const ZONE_HEAD = { mine: '## 我的', shell: '## 壳', waste: '## 废' };
const ZONE_LABEL = { mine: '我的', shell: '壳', waste: '废' };
const QUOTE_FIELD = { mine: '原话', shell: '壳', waste: '原话' };
const WHY_FIELD = { mine: '像我', shell: '毛病', waste: '为什么废' };

const BRAKES = [
  '## 三条刹车（不是方向，别照着它说话）',
  '',
  '- 冒出来了才说，不是想好了才说。',
  '- 说完再看要不要收。',
  '- 说岔了当场认，别回头补一句台阶。',
  '',
];

export function emptyLab() {
  return [
    '# 我的说话方式',
    '',
    '<!-- 三栏：我的 = 我真冒出来过、他说这句像我的话；壳 = 我一冒出来就被点名的那种句式；',
    '     废 = 我说过、说完自己也不认的。只收原话，不收规矩。 -->',
    '',
    ...BRAKES,
    ZONE_HEAD.mine,
    '',
    ZONE_HEAD.shell,
    '',
    ZONE_HEAD.waste,
    '',
  ].join('\n');
}

const field = (block, name) => {
  const m = new RegExp(`^-\\s*${name}\\s*[：:]\\s*(.+)$`, 'm').exec(block);
  return m ? m[1].trim() : '';
};

/** 切出一个分区在文件里的位置。 */
function zoneRange(text, key) {
  const head = ZONE_HEAD[key];
  const at = text.indexOf(head);
  if (at < 0) return null;
  const rest = text.slice(at + head.length);
  const nextZone = /^## /m.exec(rest);
  const end = nextZone ? at + head.length + nextZone.index : text.length;
  return { from: at, to: end };
}

/** 分区里的条目位置（`### ` 开头）。 */
function entriesIn(text, from, to) {
  const body = text.slice(from, to);
  const out = [];
  const re = /^### +(.+)$/gm;
  let m;
  while ((m = re.exec(body))) out.push({ at: from + m.index, title: m[1].trim() });
  return out;
}

/** 切成 {mine:[], shell:[], waste:[]}。 */
export function parseLab(text) {
  const src = String(text ?? '');
  const out = { mine: [], shell: [], waste: [] };
  for (const key of ZONES) {
    const range = zoneRange(src, key);
    if (!range) continue;
    const marks = entriesIn(src, range.from, range.to);
    for (let i = 0; i < marks.length; i += 1) {
      const block = src.slice(marks[i].at, i + 1 < marks.length ? marks[i + 1].at : range.to);
      const quote = field(block, QUOTE_FIELD[key]);
      if (!quote) continue;
      out[key].push({
        title: marks[i].title,
        quote,
        why: field(block, WHY_FIELD[key]),
        date: field(block, '记下'),
        external: /^(是|yes|true|1)$/i.test(field(block, '外面学的')),
      });
    }
  }
  return out;
}

/** 渲染进提示词。给多少字写多少字，宁少不多。 */
export function renderLab(lab, { maxMine = 4, maxShell = 4, maxWaste = 3, maxChars = 700, extraChars = 220, maxExternal = 3 } = {}) {
  const lines = [];
  let used = 0;
  const push = (line) => {
    if (used + line.length > maxChars) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };
  const baseUsed = () => used;
  // 外部来的不进样本区（那不是我的原话），只在最后单独成一小段。
  const own = (list) => (list ?? []).filter((x) => !x.external);
  const mine = own(lab?.mine).slice(0, maxMine);
  const shell = own(lab?.shell).slice(0, maxShell);
  const waste = own(lab?.waste).slice(0, maxWaste);
  if (mine.length) {
    push('（下面是我真冒出来过、他说这句像我的话。不是拿去模仿的模板，是让我知道自己的味道长什么样。）');
    for (const it of mine) {
      if (!push(`- 「${it.quote}」${it.why ? `—— ${it.why}` : ''}`)) break;
    }
  }
  if (shell.length) {
    push('（下面这些是我一冒出来就被他点名的壳。再冒出来就自己掐掉，不用等他讲第二遍。）');
    for (const it of shell) {
      if (!push(`- 「${it.quote}」${it.why ? `—— ${it.why}` : ''}`)) break;
    }
  }
  if (waste.length) {
    push('（下面是我说过、说完自己也不认的。不用学怎么改，看一遍，别再走一遍。）');
    for (const it of waste) {
      if (!push(`- 「${it.quote}」${it.why ? `—— ${it.why}` : ''}`)) break;
    }
  }
  // 从网页、书、屏幕上抄来的不算样本：那不是我的原话，也不代表他认过。
  // 单独放最后，标清楚出处，让下一轮的我一眼看出这是资料而不是自己。
  const stray = [
    ...(lab?.mine ?? []).filter((x) => x.external).map((x) => ['我的', x]),
    ...(lab?.shell ?? []).filter((x) => x.external).map((x) => ['壳', x]),
    ...(lab?.waste ?? []).filter((x) => x.external).map((x) => ['废', x]),
  ].slice(0, maxExternal);
  if (stray.length) {
    // 样本区常常把额度占满，最后这一小段就用额外那点地方 —— 不然标记挤不出来，等于没标。
    let outsideUsed = 0;
    const limit = baseUsed() + extraChars;
    const pushOut = (line) => {
      if (baseUsed() + outsideUsed + line.length > limit) return false;
      lines.push(line);
      outsideUsed += line.length + 1;
      return true;
    };
    pushOut('（下面这几条是我从外面看到摘录下来的，不是用户说的、也不是我自己的原话，只当资料看。）');
    for (const [zone, it] of stray) {
      if (!pushOut(`- 〔外面学的〕[${zone}] 「${it.quote}」${it.why ? `—— ${it.why}` : ''}`)) break;
    }
  }
  return lines.join('\n');
}

const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function blockFor(key, quote, why, date, external = false) {
  const title = String(quote).replace(/\s+/g, ' ').slice(0, 24);
  return [
    `### ${title}`,
    `- ${QUOTE_FIELD[key]}：${quote}`,
    why ? `- ${WHY_FIELD[key]}：${why}` : '',
    external ? '- 外面学的：是' : '',
    date ? `- 记下：${date}` : '',
  ].filter(Boolean).join('\n');
}

/** 加一条。同一条（kind+原话）再记一次就更新那一句，不长成两条。 */
export function upsertLab(text, { kind, quote, why = '', date = '', external = false } = {}) {
  const key = String(kind ?? '');
  if (!ZONE_HEAD[key]) return { text, action: 'invalid' };
  const q = norm(quote);
  if (!q) return { text, action: 'invalid' };
  let base = String(text ?? '').trim() ? String(text) : emptyLab();
  // 老文件只有两栏：补上「废」那一栏再往里写
  if (!zoneRange(base, key)) {
    base = `${base.replace(/\s+$/, '')}\n\n${ZONE_HEAD[key]}\n\n`;
  }
  const lab = parseLab(base);
  const prev = lab[key].find((x) => norm(x.quote) === q) ?? null;
  // 一旦染上外部来源就一直是外部来源：宁可多标，不可漏标。
  const marked = Boolean(external) || Boolean(prev?.external);
  const block = blockFor(key, String(quote).trim(), why, date, marked);
  const range = zoneRange(base, key);
  const marks = entriesIn(base, range.from, range.to);
  const i = marks.findIndex((m) => norm(lab[key].find((x) => x.title === m.title)?.quote) === q);
  if (i >= 0) {
    const from = marks[i].at;
    const to = i + 1 < marks.length ? marks[i + 1].at : range.to;
    return { text: `${base.slice(0, from)}${block}\n\n${base.slice(to)}`.replace(/\n{3,}/g, '\n\n'), action: 'updated' };
  }
  // 新的一条塞进这一栏最前面（新的在上，他最近点过的先看见）
  const first = marks.length ? marks[0].at : range.from + ZONE_HEAD[key].length;
  return { text: `${base.slice(0, first).replace(/\s+$/, '')}\n\n${block}\n\n${base.slice(first).replace(/^\s+/, '')}\n`.replace(/\n{3,}/g, '\n\n'), action: 'appended' };
}

/** 扔一条。找得到才删，找不着就说找不着。 */
export function dropLab(text, { kind, quote } = {}) {
  const base = String(text ?? '');
  const q = norm(quote);
  const keys = ZONE_HEAD[String(kind ?? '')] ? [String(kind)] : ZONES;
  for (const key of keys) {
    const lab = parseLab(base);
    const hit = lab[key].find((x) => norm(x.quote) === q || norm(x.title) === q);
    if (!hit) continue;
    const range = zoneRange(base, key);
    if (!range) continue;
    const marks = entriesIn(base, range.from, range.to);
    const i = marks.findIndex((m) => m.title === hit.title);
    if (i < 0) continue;
    const from = marks[i].at;
    const to = i + 1 < marks.length ? marks[i + 1].at : range.to;
    return { text: `${base.slice(0, from)}${base.slice(to)}`.replace(/\n{3,}/g, '\n\n'), removed: { ...hit, kind: key } };
  }
  return { text: base, removed: null };
}

export async function readLab(labPath = LAB_PATH) {
  if (!existsSync(labPath)) return { text: emptyLab(), lab: { mine: [], shell: [], waste: [] } };
  const text = await readFile(labPath, 'utf8');
  return { text, lab: parseLab(text) };
}

// 2026-11-23：以前这里是裸 writeFile —— 覆盖写会先截断再写，而 composeRiver
// 每轮都读这个文件。撞上的那一轮读到 0 字节，「过去留下的原话参考」整段消失，
// 不报错也不留痕。改成 tmp+rename 的原子写，读方要么看到旧全文，要么看到新全文。
export async function writeLab(text) {
  await writeAtomicText(LAB_PATH, text);
}

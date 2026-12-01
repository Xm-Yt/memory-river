import { roughTokensOf } from './lib/budget-room.mjs';

export const RIVER_SECTION_SEPARATOR = '\n\n---\n\n';
// 数字越小越先抢额度（只对 trimable 段生效）。没登记的段一律按 4 处理 —— 也就是
// 最先被裁。下面两条 2026-11-23 补的，都是「短但一旦丢了就会出事」的段：
//
// 记忆检索状态（0.5）：追问过往却没查到时的诚实刹车。它只有一两行，但丢了它，
//   我就会在「没查到」的情况下靠猜硬圆，等于把不确定说成记得。
// 原话参考（1.5）：语气参照。以前按 4 处理，预算一紧整段消失，语气立刻回到底色模板。
//
// 知识库（3.5）：2026-11-23 补。它是目录和卡片指针，不是正文 —— 挤掉了只是这一轮
//   少看见「我攒过什么」，下一轮还能再进来；而记忆支流和诚实边界挤掉就是真的丢事、
//   真的把不确定说成记得。所以排在它们之后被裁，但比没登记（4）的先保。
const priority = new Map([
  ['近几轮', 0], ['记忆检索状态', 0.5], ['上一次说到哪儿', 1], ['原话参考', 1.5],
  ['今日置顶', 2], ['场景手艺', 2.5], ['记忆支流', 3], ['冷档案回忆', 3], ['知识库', 3.5],
]);

/** 按优先级分配额度，按原有顺序渲染。带来源的段只裁整条。 */
export function budgetRiverSections(sections, limit) {
  const selected = new Map();
  const dropped = [];
  const capped = [];
  let chars = 0;

  const cost = (body) => chars + body.length + (selected.size ? RIVER_SECTION_SEPARATOR.length : 0);
  function keep(section, body, rows = section.rows) {
    chars = cost(body);
    selected.set(section, { ...section, body, chars: body.length, rows });
  }

  for (const section of sections) {
    if (section.body && !section.trimable) keep(section, section.body);
  }
  const optional = sections.filter((s) => s.body && s.trimable)
    .sort((a, b) => (priority.get(a.name) ?? 4) - (priority.get(b.name) ?? 4));
  for (const section of optional) {
    if (Math.ceil(cost(section.body) / 1.3) <= limit) {
      keep(section, section.body);
      continue;
    }

    if (section.rows && section.rows.length > 1) {
      const retained = [];
      let body = section.heading;
      const tail = section.name === '近几轮';
      const rows = tail ? section.rows.toReversed() : section.rows;
      for (const row of rows) {
        const size = body.length + 1 + row.line.length;
        if (Math.ceil((chars + size + (selected.size ? RIVER_SECTION_SEPARATOR.length : 0)) / 1.3) > limit) break;
        if (tail) retained.unshift(row); else retained.push(row);
        body = [section.heading, ...retained.map((item) => item.line)].join('\n');
      }
      if (retained.length) {
        keep(section, body, retained);
        capped.push(section.name + ' ' + section.body.length + '→' + body.length);
        continue;
      }
    }
    dropped.push(section.name);
  }

  const kept = sections.map((section) => selected.get(section)).filter(Boolean);
  const prompt = kept.map((section) => section.body).join(RIVER_SECTION_SEPARATOR);
  return { kept, prompt, tokens: roughTokensOf(prompt), dropped, capped };
}

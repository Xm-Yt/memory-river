import { roughTokensOf } from './lib/budget-room.mjs';

export const RIVER_SECTION_SEPARATOR = '\n\n---\n\n';
// 数字越小越先抢额度（只对 trimable 段生效）。没登记的段一律按 4 处理 —— 也就是
// 最先被裁。自定义 sectionProvider 也可在 section.priority 上显式指定数字优先级。
const priority = new Map([
  ['近几轮', 0], ['记忆检索状态', 0.5], ['上一次说到哪儿', 1],
  ['今日置顶', 2], ['记忆支流', 3], ['冷档案回忆', 3], ['今天早些时候', 4.5],
]);

function sectionPriority(section) {
  return typeof section?.priority === 'number' && Number.isFinite(section.priority)
    ? section.priority
    : (priority.get(section?.name) ?? 4);
}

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
    .sort((a, b) => sectionPriority(a) - sectionPriority(b));
  for (const section of optional) {
    if (Math.ceil(cost(section.body) / 1.3) <= limit) {
      keep(section, section.body);
      continue;
    }

    if (section.rows && section.rows.length > 1) {
      const retained = [];
      let body = section.heading;
      const tail = section.name === '近几轮' || section.name === '今天早些时候';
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

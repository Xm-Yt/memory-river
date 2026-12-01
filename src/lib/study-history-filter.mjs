/**
 * 旧学习投递的历史过滤。
 *
 * 旧版学习会话会把网页正文包装成一条 `user:"study"` 的入站消息写进聊天流水，
 * 再由普通对话模型回一句。原文不能删，但它不该继续进入今日上下文、摘要、锚、
 * 检索、历史搜索或界面聊天历史。
 *
 * 这里只做读取面过滤；日志文件保持原样。
 */

import { userTextWithoutGeneratedImageSuffix } from './message-identity.mjs';

const LEGACY_ID = /^(?:in-)?(?:study|readbook)-/i;
const STUDY_BY = new Set(['study', 'scheduled-study', 'readbook']);

export function hasLegacyStudySource(item) {
  if (typeof item === 'string') return /\bin-study-[\w-]+/i.test(item);
  if (!item || typeof item !== 'object') return false;
  return [...(Array.isArray(item.from) ? item.from : []), ...(Array.isArray(item.sources) ? item.sources.map(source => source?.id) : [])]
    .some(id => /^(?:in-)?study-/i.test(String(id ?? '')));
}

export function isLegacyStudyRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  const id = String(row.id ?? '').trim();
  const by = String(row.by ?? '').trim().toLowerCase();
  const user = String(row.user ?? '').trim().toLowerCase();
  return LEGACY_ID.test(id)
    || STUDY_BY.has(by)
    || user === 'study' || user === 'book';
}

export function isSyntheticUserRow(row) {
  if (!row || typeof row !== 'object' || row.self) return false;
  const id = String(row.id ?? '');
  const by = String(row.by ?? '').toLowerCase();
  return /^(?:in-)?journal-nudge-/i.test(id) || by === 'file-drop' || (by === 'desktop' && /^(?:in-)?desk:/i.test(id));
}

export function hasSyntheticUserSource(item) {
  const pattern = /(?:^|[^\w])(?:in-)?(?:journal-nudge-|desk:|drop:)/i;
  if (typeof item === 'string') return pattern.test(item);
  if (!item || typeof item !== 'object') return false;
  return [...(Array.isArray(item.from) ? item.from : []), ...(Array.isArray(item.sources) ? item.sources.map(source => source?.id) : [])]
    .some(id => pattern.test(String(id ?? '')));
}

/**
 * 把一条旧学习投递和紧跟在它后面的、由她自己产生的回复一起排除。
 * 遇到下一条真实入站消息或下一条学习投递就结束这一段。
 *
 * `items` 可以是原始 row，也可以是 `{ row, ... }` 包装。
 * 返回保留下来的同形状项目，不改原文。
 */
export function filterStudyHistoryItems(items) {
  const list = Array.isArray(items) ? items : [];
  const out = [];
  let droppingStudyReply = false;
  for (const item of list) {
    const row = item?.row ?? item;
    const legacy = isLegacyStudyRow(row);
    if (legacy) {
      droppingStudyReply = true;
      continue;
    }
    if (isSyntheticUserRow(row)) continue;
    if (droppingStudyReply) {
      // 下一条真实入站消息开始，才结束旧学习回复段。
      if (!row?.self) droppingStudyReply = false;
      else continue;
    }
    const text = userTextWithoutGeneratedImageSuffix(row);
    if (text !== String(row?.text ?? '')) {
      const clean = { ...row, text };
      out.push(item?.row ? { ...item, row: clean } : clean);
    } else out.push(item);
  }
  return out;
}

export function filterStudyHistoryRows(rows) {
  return filterStudyHistoryItems(rows);
}

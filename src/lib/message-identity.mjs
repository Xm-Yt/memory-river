/** Current inbound rows use this prefix regardless of the source route. */
export function incomingLedgerId(messageId) {
  return 'in-' + String(messageId).trim();
}

// 历史版本把图片识别写在原话末尾。只处理带图片附件、且尾缀与附件名一致的旧记录。
// 原始日志不变；无法明确辨认的内容原样保留。
export function userTextWithoutGeneratedImageSuffix(row) {
  let text = String(row?.text ?? '');
  if (!row || row.self) return text;
  const attachments = Array.isArray(row.attachments) ? row.attachments : [];
  if (attachments.some(item => item?.kind === 'audio' || String(item?.mime ?? '').toLowerCase().startsWith('audio/'))) {
    const marker = '【语音转写】';
    const index = text.lastIndexOf(`\n${marker}`);
    if (index >= 0) text = text.slice(0, index);
    else if (text.startsWith(marker)) text = '';
  }
  if (attachments.some(item => item?.kind === 'image' || String(item?.mime ?? '').toLowerCase().startsWith('image/'))) {
    const names = attachments.filter(item => item?.kind !== 'sticker').map(item => String(item?.name ?? '').replace(/[\r\n]/g, ' ').slice(0, 160));
    const prefix = `\n（附件：${names.join('、')}｜`;
    const index = text.lastIndexOf(prefix);
    if (index >= 0 && text.endsWith('）')) {
      const suffix = text.slice(index + prefix.length, -1);
      if (suffix.startsWith('图里是：') || suffix === '图片识别暂不可用') return text.slice(0, index);
    }
  }
  if (row.media) {
    const prefix = `[图片: ${String(row.media)}｜图里是：`;
    const index = text.lastIndexOf(prefix);
    if (index >= 0 && text.endsWith(']')) return text.slice(0, index);
  }
  return text;
}

export function hasGeneratedImageSource(value) {
  const hasMarker = text => /(?:（附件：|\[图片:\s)[^\n]*?｜图里是：|【语音转写】/i.test(String(text ?? ''));
  if (typeof value === 'string') return hasMarker(value);
  if (!value || typeof value !== 'object') return false;
  return (Array.isArray(value.sources) ? value.sources : []).some(source => hasMarker(source?.text));
}

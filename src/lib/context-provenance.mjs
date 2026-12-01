// Metadata only. Offsets use JS UTF-16 indices; never add IDs to the model text.
export function messageRef(conversation, item) {
  const row = item?.row ?? item ?? {};
  const source = item?.source;
  return {
    conversation, messageId: typeof row.id === 'string' ? row.id : null,
    self: typeof row.self === 'boolean' ? row.self : null,
    file: typeof source?.file === 'string' ? source.file : null,
    line: Number.isSafeInteger(source?.line) && source.line > 0 ? source.line : null,
  };
}

export function attachMessageSpans(section, lines, refs) {
  const block = lines.join('\n');
  // The caller constructed this exact suffix. Do not search for equal messages.
  if (!block || lines.length !== refs.length || !section.body.endsWith(block)) return section;
  let offset = section.body.length - block.length;
  section.messageSpans = lines.map((line, i) => {
    const { truncatedOriginal, ...ref } = refs[i];
    const span = { ...ref, ...(truncatedOriginal ? { truncatedOriginal: true } : {}), start: offset, end: offset + line.length };
    offset += line.length + 1;
    return span;
  });
  return section;
}

/**
 * Attach provenance to a block that is derived from messages rather than copied
 * verbatim from them. Anchors are segment-level; summaries are a compressed set.
 * Callers can pass an empty source list, which is intentionally rendered as
 * `unknown` instead of pretending there is an exact source.
 */
export function attachProvenanceSpans(section, lines, spans) {
  const block = lines.join('\n');
  if (!block || lines.length !== spans.length || !section.body.endsWith(block)) return section;
  let offset = section.body.length - block.length;
  section.provenanceSpans = spans.map((span, i) => {
    const row = {
      sourceKind: String(span?.sourceKind ?? 'unknown'),
      derivation: String(span?.derivation ?? 'unknown'),
      sources: Array.isArray(span?.sources) ? span.sources.filter(Boolean) : [],
      sourcesComplete: span?.sourcesComplete === true,
      start: offset,
      end: offset + lines[i].length,
    };
    offset += lines[i].length + 1;
    return row;
  });
  return section;
}

export function attachProvenanceBlocks(section, blocks) {
  const rows = (Array.isArray(blocks) ? blocks : [])
    .filter((block) => typeof block?.text === 'string' && block.text.length > 0);
  if (rows.length === 0) return section;
  const spans = [];
  let cursor = 0;
  for (const block of rows) {
    let start = section.body.indexOf(block.text, cursor);
    if (start < 0) start = section.body.indexOf(block.text);
    if (start < 0) return section;
    const span = block.span ?? {};
    const sources = Array.isArray(span.sources) ? span.sources.filter(Boolean) : [];
    spans.push({
      sourceKind: String(span.sourceKind ?? 'unknown'),
      derivation: String(span.derivation ?? 'unknown'),
      sources,
      sourcesComplete: span.sourcesComplete === true,
      start,
      end: start + block.text.length,
    });
    cursor = start + block.text.length;
  }
  section.provenanceSpans = spans;
  return section;
}

export function retainedRange(body, result, keep) {
  if (!result || typeof result.cut !== 'string' || typeof result.text !== 'string' || result.was !== body.length) return null;
  if (result.how === '没超') return result.cut === body && result.text === body ? [0, body.length] : null;
  if (!['按字', '按行', '按条'].includes(result.how) || !result.cut) return null;
  if (keep === 'tail' && body.endsWith(result.cut) && result.text.endsWith(result.cut)) return [body.length - result.cut.length, body.length];
  if (keep === 'head' && body.startsWith(result.cut) && result.text.startsWith(result.cut)) return [0, result.cut.length];
  return null;
}

export function contextProvenance(sections) {
  return sections.filter(s => s.messageSpans || s.provenanceSpans).map(s => {
    const items = [
      ...(s.messageSpans ?? []).map(({ start, end, ...ref }) => {
        const range = s.sourceRange === undefined ? [0, (s.origBody ?? s.body).length] : s.sourceRange;
        const located = ref.conversation && ref.file && ref.line;
        const whole = Boolean(range) && range[0] <= start && range[1] >= end;
        const overlaps = Boolean(range) && range[0] < end && range[1] > start;
        const state = s.isEmpty || !overlaps ? 'omitted'
          : !located || !range ? 'unknown'
          : whole ? (ref.truncatedOriginal ? 'partial' : 'complete')
          : 'partial';
        return { ...ref, sourceKind: 'message', derivation: 'exact', state };
      }),
      ...(s.provenanceSpans ?? []).map(({ start, end, ...span }) => {
        const range = s.sourceRange === undefined ? [0, (s.origBody ?? s.body).length] : s.sourceRange;
        const whole = Boolean(range) && range[0] <= start && range[1] >= end;
        const overlaps = Boolean(range) && range[0] < end && range[1] > start;
        const completeSources = span.sourcesComplete
          && span.sources.length > 0
          && span.sources.every(ref => ref && ref.conversation && ref.file && ref.line);
        const state = s.isEmpty || !overlaps ? 'omitted'
          : !whole ? 'partial'
          : completeSources ? 'complete'
          : 'unknown';
        return { ...span, state };
      }),
    ].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
    return {
      section: s.name,
      items: items.map(({ start, end, ...item }) => item),
    };
  });
}

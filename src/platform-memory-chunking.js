// Deterministic, rebuildable text chunking for memory evidence windows.
// Offsets are JavaScript UTF-16 code units: start inclusive, end exclusive.
export const OFFSET_UNIT = 'utf-16-code-unit';
export const CHUNK_VERSION = 'sentence-v1';

const SENTENCE_END = /[。！？!?；;]/;
const PARAGRAPH_END = /\n\s*\n/;

function safeBoundary(text, index) {
  // Never split a surrogate pair (emoji, rare CJK ext).
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index - 1);
  return code >= 0xd800 && code <= 0xdbff ? index + 1 : index;
}

/**
 * Split text into chunks at paragraph and sentence boundaries.
 * Design rule from the plan: a negation and its correction stay in one chunk
 * ("不是周三，是周四" must never become two independent chunks).
 */
export function splitTextChunks(text, options = {}) {
  const source = String(text || '');
  const maxChars = Math.max(64, Math.min(4000, Number(options.maxChars) || 320));
  const minChars = Math.max(16, Math.min(maxChars, Number(options.minChars) || 60));
  if (!source) return [];
  const boundaries = [0];
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (PARAGRAPH_END.test(source.slice(i, i + 2)) || SENTENCE_END.test(char)) {
      let end = i + 1;
      // Include closing quotes/brackets after sentence punctuation.
      while (end < source.length && /[”’」』）)\]]/.test(source[end])) end += 1;
      boundaries.push(safeBoundary(source, end));
    }
  }
  boundaries.push(source.length);
  const unique = [...new Set(boundaries)].sort((a, b) => a - b);

  // Build raw spans, merge tiny spans forward, then split over-long spans at safe maxChars.
  const spans = [];
  for (let i = 0; i + 1 < unique.length; i += 1) {
    const start = unique[i], end = unique[i + 1];
    if (end <= start) continue;
    spans.push({ start, end });
  }
  const merged = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span.end - last.start <= minChars * 2 && last.end - last.start < maxChars / 2) {
      last.end = span.end;
    } else merged.push({ ...span });
  }
  const chunks = [];
  for (const span of merged) {
    let start = span.start;
    while (start < span.end) {
      let end = Math.min(span.end, start + maxChars);
      if (end < span.end) {
        // Prefer the last sentence/paragraph boundary inside the limit.
        let cut = -1;
        for (let i = end; i > start + Math.floor(maxChars / 2); i -= 1) {
          if (SENTENCE_END.test(source[i - 1]) || /\n/.test(source[i - 1])) { cut = i; break; }
        }
        if (cut > start) end = safeBoundary(source, cut);
        else end = safeBoundary(source, end);
      }
      const piece = source.slice(start, end);
      if (piece) chunks.push({ index: chunks.length, start, end, text: piece, hash: null });
      start = end;
    }
  }
  return chunks.map(chunk => ({
    ...chunk,
    // Filled by the caller that has crypto; keeping this module dependency-free.
    chunk_id: null,
    version: CHUNK_VERSION,
    offset_unit: OFFSET_UNIT,
  }));
}

export function encodeChunkId(sourceId, sourceRevision, chunk) {
  // Stable across rebuilds: depends only on source identity, revision and exact span.
  return `ch_${String(sourceId)}_r${Number(sourceRevision) || 1}_${chunk.index}_${chunk.start}_${chunk.end}`;
}

/** Locate the chunk containing an offset (used by read_memory without an explicit chunk). */
export function chunkAtOffset(chunks, offset) {
  return chunks.find(chunk => offset >= chunk.start && offset < chunk.end) || chunks.at(-1) || null;
}

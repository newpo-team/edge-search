/**
 * Highlighting and snippets, computed from the original field text with the index analyzer, so every backend marks
 * exactly the words that matched (including stemmed forms, prefix completions and typo corrections).
 *
 * @module
 */
import type { Analyzer, Word } from './text.js';
import type { HighlightOptions } from './types.js';

/** Which index terms count as matches: exact terms plus prefixes (from the prefix-completed last word). */
export interface TermMatcher {
  exact: ReadonlySet<string>;
  prefixes: readonly string[];
}

export function makeMatcher(exact: Iterable<string>, prefixes: Iterable<string> = []): TermMatcher {
  return { exact: new Set(exact), prefixes: [...new Set(prefixes)] };
}

export function termMatches(m: TermMatcher, term: string): boolean {
  if (m.exact.has(term)) return true;
  for (const p of m.prefixes) if (term.startsWith(p)) return true;
  return false;
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/**
 * Marks matched words in `text`. Long texts (more than `snippetWords` words) are cut to the window with the most
 * matches. Returns null when nothing in the text matched.
 */
export function highlight(text: string, analyzer: Analyzer, m: TermMatcher, o: HighlightOptions = {}): string | null {
  const pre = o.pre ?? '<mark>';
  const post = o.post ?? '</mark>';
  const esc = o.escapeHtml === false ? (s: string) => s : escapeHtml;
  const ellipsis = o.ellipsis ?? '…';
  const size = o.snippetWords ?? 30;
  const words: Word[] = analyzer.words(text);
  const hit = words.map((w) => !!w.term && termMatches(m, w.term));
  if (!hit.some(Boolean)) return null;
  let from = 0;
  let to = words.length;
  if (size > 0 && words.length > size) {
    // Sliding window with the most matches; ties → earliest. Start one word before the first match for context.
    let best = 0;
    let bestAt = 0;
    let cur = 0;
    for (let i = 0; i < words.length; i++) {
      if (hit[i]) cur++;
      if (i >= size && hit[i - size]) cur--;
      if (i >= size - 1 && cur > best) {
        best = cur;
        bestAt = i - size + 1;
      }
    }
    const first = hit.indexOf(true, bestAt);
    from = Math.max(0, Math.min(bestAt, first - 1));
    to = Math.min(words.length, from + size);
  }
  const start = from === 0 ? 0 : words[from]!.start;
  const end = to === words.length ? text.length : words[to - 1]!.end;
  let out = from > 0 ? ellipsis : '';
  let pos = start;
  for (let i = from; i < to; i++) {
    if (!hit[i]) continue;
    const w = words[i]!;
    out += esc(text.slice(pos, w.start)) + pre + esc(text.slice(w.start, w.end)) + post;
    pos = w.end;
  }
  out += esc(text.slice(pos, end));
  if (to < words.length) out += ellipsis;
  return out;
}

/**
 * Highlights and matched terms for one hit, from its stored document. Shared by every backend so they mark the same
 * words. Only text fields present in the stored document can be highlighted.
 */
export function annotate(
  doc: Record<string, unknown> | undefined,
  textFields: readonly string[],
  analyzer: Analyzer,
  m: TermMatcher,
  want: { highlight?: boolean | HighlightOptions; matches?: boolean },
): { highlights?: Record<string, string>; matches?: Record<string, string[]> } {
  const out: { highlights?: Record<string, string>; matches?: Record<string, string[]> } = {};
  if (!want.highlight && !want.matches) return out;
  const ho = typeof want.highlight === 'object' ? want.highlight : {};
  const hlFields = ho.fields ? new Set(ho.fields) : null;
  if (want.highlight) out.highlights = {};
  if (want.matches) out.matches = {};
  for (const f of textFields) {
    const v = doc?.[f];
    if (v == null) continue;
    const text = Array.isArray(v)
      ? v
          .filter((x) => x != null)
          .map(String)
          .join(' · ')
      : String(v);
    if (want.matches) {
      const found = new Set<string>();
      for (const t of analyzer.terms(text)) if (termMatches(m, t)) found.add(t);
      if (found.size) out.matches![f] = [...found];
    }
    if (want.highlight && (!hlFields || hlFields.has(f))) {
      const h = highlight(text, analyzer, m, ho);
      if (h !== null) out.highlights![f] = h;
    }
  }
  return out;
}

/**
 * Query parsing: free text → required terms, phrases, exclusions and the prefix-completed last word.
 *
 * Syntax (deliberately small, forgiving — never throws):
 * - `senior engineer` — both words must match (AND).
 * - `"machine learning"` — the words must appear next to each other, in order.
 * - `-intern`, `-"part time"` — exclude documents containing the word / phrase.
 * - the last word is prefix-completed (`eng` → `engineer`) unless the query ends with whitespace or a quote.
 * - a word that splits into several index terms (`e-mail`, `full-time`) is treated as a phrase.
 *
 * @module
 */
import type { Analyzer } from './text.js';

export interface QueryTerm {
  /** Index terms, in order (one for a plain word, several for a phrase). */
  terms: string[];
  /** Terms must be adjacent and in order. */
  phrase: boolean;
  /** Prefix-complete the last term. */
  prefix: boolean;
  /** The text as typed. */
  raw: string;
}

export interface ParsedQuery {
  /** Required terms / phrases (ANDed). */
  include: QueryTerm[];
  /** Excluded terms / phrases. */
  exclude: QueryTerm[];
  /** True when the query had words but every one was a stop word (backends then return nothing). */
  onlyStopWords: boolean;
  /** Normalized index terms of the whole positive query, in order — for head-field bonuses. */
  headTerms: string[];
}

/** Splits a query into terms. `prefix` (default true) enables completion of the last word. */
export function parseQuery(q: string | undefined, analyzer: Analyzer, opts: { prefix?: boolean } = {}): ParsedQuery {
  const text = (q ?? '').slice(0, 1024);
  const include: QueryTerm[] = [];
  const exclude: QueryTerm[] = [];
  let sawWords = false;
  // Tokens: optional '-', then a quoted phrase (closing quote optional) or a run of non-space characters.
  const re = /(-?)(?:"([^"]*)"?|(\S+))/g;
  let lastEnd = 0;
  let lastWasQuoted = false;
  for (const m of text.matchAll(re)) {
    const neg = m[1] === '-' && (m[2] !== undefined || (m[3] ?? '').length > 0);
    const quoted = m[2] !== undefined;
    const body = quoted ? m[2]! : (m[3] ?? '');
    const terms = analyzer.terms(body);
    if (analyzer.words(body).length) sawWords = true;
    lastEnd = m.index + m[0].length;
    lastWasQuoted = quoted;
    if (!terms.length) continue;
    const t: QueryTerm = { terms, phrase: quoted || terms.length > 1, prefix: false, raw: m[0] };
    (neg ? exclude : include).push(t);
  }
  const endsOpen = text.length > 0 && lastEnd === text.length && !/\s$/.test(text) && !lastWasQuoted;
  if (opts.prefix !== false && endsOpen && include.length) {
    const last = include[include.length - 1]!;
    // Only complete what the user is still typing: the final, unquoted word of the query.
    const lastTerm = last.terms[last.terms.length - 1]!;
    if (!last.raw.startsWith('"') && text.trimEnd().endsWith(last.raw) && lastTerm.length >= 2) last.prefix = true;
  }
  const headTerms = include.flatMap((t) => t.terms);
  return { include, exclude, onlyStopWords: sawWords && !include.length && !exclude.length, headTerms };
}

/** True when the parsed query matches everything (no positive or negative terms). */
export function isEmptyQuery(p: ParsedQuery): boolean {
  return !p.include.length && !p.exclude.length;
}

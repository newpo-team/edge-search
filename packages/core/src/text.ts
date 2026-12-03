/**
 * Text analysis: normalization, tokenization (Unicode-aware, with dictionary segmentation for scripts written without
 * spaces), stop words and light stemming. Every backend indexes and queries through the same {@link Analyzer}, so a
 * query term always matches the way the document was indexed.
 *
 * @module
 */
import { stemmer as porterStemmer } from 'stemmer';
import type { TextOptions } from './types.js';

/** The default stop-word list: very common English function words. */
export const DEFAULT_STOP_WORDS: readonly string[] = [
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'of', 'on', 'or', 'the',
  'to', 'with', 'your', 'you', 'that', 'this',
]; // prettier-ignore

/** Lower-case and strip accents / combining marks (NFKD). `Café` → `cafe`, `ﬁ` → `fi`. */
export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase();
}

/**
 * Light English plural stemming: `agents → agent`, `services → service`, `companies → company`. Leaves short words,
 * words with digits and `-ss` / `-us` / `-is` endings alone. Deliberately conservative: it only folds plurals.
 */
export function stem(w: string): string {
  if (w.length <= 3 || /\d/.test(w)) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith('sses')) return w.slice(0, -2);
  if (/(ss|us|is)$/.test(w)) return w;
  if (w.endsWith('s') && /^[a-z]+$/.test(w)) return w.slice(0, -1);
  return w;
}

/**
 * Porter stemming (the `stemmer` package, MIT) for lower-case ASCII words; words with digits or other letters are
 * kept as they are.
 */
export function porterStem(w: string): string {
  return /^[a-z]+$/.test(w) ? porterStemmer(w) : w;
}

/** A word found in a text: its position in the source and the index term it maps to (null for a stop word). */
export interface Word {
  /** The index term (normalized, stemmed), or null when the word is a stop word. */
  term: string | null;
  /** Offsets into the source text (UTF-16 code units, end exclusive). */
  start: number;
  end: number;
}

// Letters, digits and combining marks form words; everything else separates them.
const WORD_RE = /[\p{L}\p{N}\p{M}]+/gu;
// Scripts written without spaces between words: segment these runs with Intl.Segmenter (or bigrams).
const NOSPACE_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
// eslint-disable-next-line no-control-regex -- the ASCII range starts at \x00
const ASCII_RE = /^[\x00-\x7f]*$/;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;

type SegmenterLike = { segment(s: string): Iterable<{ segment: string; index: number; isWordLike?: boolean }> };
const segmenters = new Map<string, SegmenterLike | null>();
function segmenter(locale: string): SegmenterLike | null {
  let s = segmenters.get(locale);
  if (s === undefined) {
    const Seg = (Intl as unknown as { Segmenter?: new (l: string, o: object) => SegmenterLike }).Segmenter;
    s = Seg ? new Seg(locale, { granularity: 'word' }) : null;
    segmenters.set(locale, s);
  }
  return s;
}

function localeFor(run: string): string {
  if (KANA_RE.test(run)) return 'ja';
  const c = run.codePointAt(0) ?? 0;
  if (c >= 0x0e00 && c <= 0x0e7f) return 'th';
  if (c >= 0x0e80 && c <= 0x0eff) return 'lo';
  if (c >= 0x1780 && c <= 0x17ff) return 'km';
  if (c >= 0x1000 && c <= 0x109f) return 'my';
  return 'zh';
}

/** Turns text into index terms. Create one with {@link createAnalyzer}; it is cheap to keep and reuse. */
export interface Analyzer {
  /** Index terms of a text, in order (stop words dropped). */
  terms(text: string): string[];
  /** Every word with its offsets and term (stop words included, with `term: null`) — for highlighting. */
  words(text: string): Word[];
  /** Maps one already-normalized token to its index term (stemming), or null for a stop word. */
  term(token: string): string | null;
  /** Synonym alternatives of an index term. */
  synonyms(term: string): readonly string[];
  readonly options: Readonly<Required<Omit<TextOptions, 'synonyms'>>> & { synonyms: Record<string, readonly string[]> };
}

/** Builds an analyzer from schema text options. */
export function createAnalyzer(options: TextOptions = {}): Analyzer {
  const stopList = options.stopWords === false ? [] : (options.stopWords ?? DEFAULT_STOP_WORDS);
  const stop = new Set(stopList.map((w) => normalize(w)));
  const stemming: boolean | 'porter' = options.stemming === 'porter' ? 'porter' : options.stemming !== false;
  const stemFn = stemming === 'porter' ? porterStem : stemming ? stem : null;
  const cjk = options.cjk ?? 'words';
  const syn = new Map<string, readonly string[]>();
  const resolved = {
    stopWords: stopList,
    stemming,
    cjk,
    synonyms: {} as Record<string, readonly string[]>,
  };

  const term = (token: string): string | null => {
    if (!token || stop.has(token)) return null;
    return stemFn ? stemFn(token) : token;
  };
  for (const [k, alts] of Object.entries(options.synonyms ?? {})) {
    const key = term(normalize(k));
    if (!key) continue;
    const list = alts.map((a) => term(normalize(a))).filter((t): t is string => !!t && t !== key);
    syn.set(key, [...new Set([...(syn.get(key) ?? []), ...list])]);
    resolved.synonyms[key] = syn.get(key)!;
  }

  const words = (text: string): Word[] => {
    const out: Word[] = [];
    if (!text) return out;
    for (const m of text.matchAll(WORD_RE)) {
      const raw = m[0];
      const base = m.index;
      if (ASCII_RE.test(raw)) {
        out.push({ term: term(raw.toLowerCase()), start: base, end: base + raw.length });
        continue;
      }
      // Split out runs of space-less scripts; everything else is one word.
      let last = 0;
      for (const r of raw.matchAll(NOSPACE_RE)) {
        if (r.index > last) pushWord(out, raw.slice(last, r.index), base + last);
        segmentRun(out, r[0], base + r.index);
        last = r.index + r[0].length;
      }
      if (last < raw.length) pushWord(out, last === 0 ? raw : raw.slice(last), base + last);
    }
    return out;
  };

  function pushWord(out: Word[], w: string, start: number) {
    // Fast path: plain ASCII needs no Unicode normalization.
    const n = ASCII_RE.test(w) ? w.toLowerCase() : normalize(w);
    out.push({ term: term(n), start, end: start + w.length });
  }

  function segmentRun(out: Word[], run: string, start: number) {
    const seg = cjk === 'words' ? segmenter(localeFor(run)) : null;
    if (seg) {
      for (const s of seg.segment(run)) {
        if (s.isWordLike === false) continue;
        pushWord(out, s.segment, start + s.index);
      }
      return;
    }
    // Bigrams: overlapping pairs of characters (code points); a single character stays a unigram.
    const chars = [...run];
    let off = 0;
    const offs = chars.map((c) => {
      const o = off;
      off += c.length;
      return o;
    });
    if (chars.length === 1) return pushWord(out, run, start);
    for (let i = 0; i + 1 < chars.length; i++) {
      const w = chars[i]! + chars[i + 1]!;
      out.push({ term: term(normalize(w)), start: start + offs[i]!, end: start + offs[i]! + w.length });
    }
  }

  return {
    terms: (text) => {
      const out: string[] = [];
      for (const w of words(text)) if (w.term) out.push(w.term);
      return out;
    },
    words,
    term,
    synonyms: (t) => syn.get(t) ?? [],
    options: resolved,
  };
}

const defaultAnalyzer = createAnalyzer();

/** Index terms of a text with the default analyzer (English stop words, plural stemming, CJK word segmentation). */
export function tokenize(text: string): string[] {
  return defaultAnalyzer.terms(text);
}

/** Text of a field value: strings as-is, arrays joined with a line break, other scalars stringified. */
export function textOf(v: unknown): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(textOf).join('\n');
  if (typeof v === 'object') return '';
  return String(v);
}

/** Keyword values of a field value (arrays flattened one level; null / undefined = none). */
export function valuesOf(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v)) return v.filter((x) => x != null && typeof x !== 'object').map((x) => String(x));
  if (typeof v === 'object') return [];
  return [String(v)];
}

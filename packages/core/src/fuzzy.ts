/**
 * Typo candidate lookup over a vocabulary.
 *
 * - {@link fuzzyTerms}: every term of a sorted vocabulary within `max` edits of a word, walking the sorted array as an
 *   implicit trie (memory backend). Adapted from MiniSearch's `fuzzySearch` (MIT, © 2022 Luca Ongaro,
 *   https://github.com/lucaong/minisearch, `src/SearchableMap/fuzzySearch.ts`), which follows Steve Hanov's "Fast and
 *   Easy Levenshtein distance using a Trie". Changes: it runs over a sorted string array (neighbouring terms share their
 *   common-prefix rows; a pruned prefix is skipped by binary search) instead of a radix tree, so the vocabulary needs
 *   no extra memory, and it counts a swap of adjacent letters as one edit (optimal string alignment), like
 *   `boundedDistance`.
 * - {@link deleteKeys}: symmetric-delete keys (SymSpell, Wolf Garbe, MIT, https://github.com/wolfgarbe/SymSpell): two
 *   words within `d` edits share a key made by deleting at most `d` letters from each. The sqlite backend stores the
 *   keys of its vocabulary in a table, so a typo's candidates are a few indexed lookups wherever the typo is.
 *
 * See THIRD_PARTY_NOTICES.md.
 *
 * @module
 */

/**
 * Every term in `sorted` (ascending, code-unit order as `Array.prototype.sort` gives) within `max` edits of `query`
 * (insert, delete, substitute, swap adjacent letters), with its distance, in vocabulary order. `query` itself is
 * included when present.
 */
export function fuzzyTerms(sorted: readonly string[], query: string, max: number): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  const n = query.length + 1; // columns
  const cap = max + 1; // every cell is clamped here: Uint8 never overflows
  const maxRows = query.length + max + 1; // terms longer than query + max are out of reach
  const m = new Uint8Array(maxRows * n).fill(cap);
  for (let j = 0; j < n; j++) m[j] = Math.min(j, cap);
  for (let r = 1; r < maxRows; r++) m[r * n] = Math.min(r, cap);
  let prev = '';
  let valid = 0; // rows 1..valid hold the prefix prev[0, valid)
  let i = 0;
  const N = sorted.length;
  outer: while (i < N) {
    const w = sorted[i]!;
    let k = 0;
    const lim = Math.min(valid, w.length);
    while (k < lim && w.charCodeAt(k) === prev.charCodeAt(k)) k++;
    for (; k < w.length; k++) {
      const row = k + 1;
      if (row >= maxRows) {
        // Longer than query + max: nothing with this prefix fits.
        i = skipPrefix(sorted, w, row, i);
        prev = w;
        valid = k;
        continue outer;
      }
      const c = w.charCodeAt(k);
      const cur = row * n;
      const up = cur - n;
      let rowMin = m[cur]!;
      const jmin = Math.max(1, row - max);
      const jmax = Math.min(n - 1, row + max);
      for (let j = jmin; j <= jmax; j++) {
        const qc = query.charCodeAt(j - 1);
        let v = Math.min(m[up + j - 1]! + (qc === c ? 0 : 1), m[up + j]! + 1, m[cur + j - 1]! + 1);
        if (row > 1 && j > 1 && c === query.charCodeAt(j - 2) && w.charCodeAt(k - 1) === qc)
          v = Math.min(v, m[up - n + j - 2]! + 1);
        if (v > cap) v = cap;
        m[cur + j] = v;
        if (v < rowMin) rowMin = v;
      }
      if (rowMin > max) {
        // Distances never shrink further down the trie (a swap reads two rows up, and the row in between bounds it).
        i = skipPrefix(sorted, w, row, i);
        prev = w;
        valid = row;
        continue outer;
      }
    }
    const d = m[w.length * n + n - 1]!;
    if (d <= max) out.push([w, d]);
    prev = w;
    valid = w.length;
    i++;
  }
  return out;
}

/**
 * Index of the first term after `from` that does not share `w`'s first `len` code units (terms sharing them are
 * contiguous). Galloping search: pruned prefixes usually cover a few terms.
 */
function skipPrefix(sorted: readonly string[], w: string, len: number, from: number): number {
  const N = sorted.length;
  let lo = from + 1;
  let step = 1;
  let hi = lo;
  while (hi < N && shares(sorted[hi]!, w, len)) {
    lo = hi + 1;
    hi += step;
    step *= 2;
  }
  if (hi > N) hi = N;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (shares(sorted[mid]!, w, len)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function shares(a: string, w: string, len: number): boolean {
  if (a.length < len) return false;
  for (let k = len - 1; k >= 0; k--) if (a.charCodeAt(k) !== w.charCodeAt(k)) return false;
  return true;
}

/** Letters of a word that delete keys are made from (longer words share keys with their first letters only). */
export const DELETE_KEY_PREFIX = 7;

/**
 * Symmetric-delete keys of a word: its first {@link DELETE_KEY_PREFIX} letters with up to `max` letters deleted,
 * each with the number of deletions. A word within `max` edits (insert, delete, substitute, swap) of another shares at
 * least one key with it, reached with at most `max` deletions on each side.
 */
export function deleteKeys(word: string, max: number, prefix = DELETE_KEY_PREFIX): Map<string, number> {
  const head = [...word].slice(0, prefix).join('');
  const out = new Map<string, number>([[head, 0]]);
  let frontier = [head];
  for (let d = 1; d <= max; d++) {
    const next: string[] = [];
    for (const s of frontier) {
      const cps = [...s];
      for (let i = 0; i < cps.length; i++) {
        const k = cps.slice(0, i).join('') + cps.slice(i + 1).join('');
        if (!out.has(k)) {
          out.set(k, d);
          next.push(k);
        }
      }
    }
    frontier = next;
  }
  return out;
}

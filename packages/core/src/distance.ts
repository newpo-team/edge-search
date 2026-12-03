/**
 * Bounded edit distance (optimal string alignment: insert, delete, substitute, swap adjacent letters) and the typo
 * budget rule every backend applies.
 *
 * @module
 */

/**
 * Edit distance with adjacent transpositions counted as one edit. Gives up early and returns `max + 1` once the
 * distance is certain to exceed `max`.
 */
export function boundedDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2]! + 1);
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Edits allowed for a query word of this length: none under 4 letters, 1 up to 7, 2 from 8. */
export const typoBudget = (len: number): number => (len < 4 ? 0 : len < 8 ? 1 : 2);

/** Score multiplier for a match reached with this many edits (exact 1, one edit 0.6, two 0.4). */
export const typoWeight = (edits: number): number => (edits <= 0 ? 1 : edits === 1 ? 0.6 : 0.4);

/** Shortest query word whose first letter may be corrected (shorter words have too many 1-edit neighbours). */
export const FIRST_LETTER_MIN_LENGTH = 5;

/**
 * Whether `candidate` may be a correction of `term` with an edit at the first letter: substitution (`gngineer`,
 * same second letter), deletion (`ngineer`: the term's first letter is the candidate's second), insertion or swap
 * (`negineer`: the term's second letter is the candidate's first). Candidates sharing the first letter are not
 * first-letter candidates (they are the regular ones). These are the keys the vocabulary lookups use.
 */
export function firstLetterCandidate(term: string, candidate: string): boolean {
  const [t0, t1] = [...term];
  const [c0, c1] = [...candidate];
  if (c0 === t0 || t0 === undefined || t1 === undefined) return false;
  return c1 === t1 || c1 === t0 || c0 === t1;
}

/**
 * Picks the best correction for `term` among candidate vocabulary terms: the fewest edits, then the most documents,
 * then alphabetical. By default candidates must share the first letter; with `firstLetter`, candidates with a typo in
 * the first letter (see {@link firstLetterCandidate}) are accepted too for words of at least
 * {@link FIRST_LETTER_MIN_LENGTH} letters, and lose ties on edits against same-first-letter candidates. Returns null
 * when nothing is within the budget.
 */
export function bestCorrection(
  term: string,
  candidates: Iterable<{ term: string; df: number }>,
  o: { firstLetter?: boolean } = {},
): { term: string; edits: number; df: number } | null {
  const budget = typoBudget(term.length);
  if (!budget) return null;
  const cross = !!o.firstLetter && term.length >= FIRST_LETTER_MIN_LENGTH;
  let best: { term: string; edits: number; df: number; same: boolean } | null = null;
  for (const c of candidates) {
    if (c.term === term) continue;
    const same = c.term[0] === term[0];
    if (!same && !(cross && firstLetterCandidate(term, c.term))) continue;
    const d = boundedDistance(term, c.term, budget);
    if (d > budget) continue;
    const better =
      !best ||
      d < best.edits ||
      (d === best.edits && (same !== best.same ? same : c.df > best.df || (c.df === best.df && c.term < best.term)));
    if (better) best = { term: c.term, edits: d, df: c.df, same };
  }
  return best && { term: best.term, edits: best.edits, df: best.df };
}

/**
 * Turns an index term (stemmed: `kubernete`, `company`) back into a word for a "did you mean" string, choosing the
 * plural / singular form closest to what the user typed (`kubernetse` → `kubernetes`).
 */
export function surfaceForm(typed: string, term: string): string {
  const cands = [term, `${term}s`, ...(term.endsWith('y') ? [`${term.slice(0, -1)}ies`] : []), `${term}es`];
  let best = term;
  let bestD = Infinity;
  for (const c of cands) {
    const d = boundedDistance(typed, c, 3) * 2 + (c.length === typed.length ? 0 : 1);
    if (d < bestD) {
      best = c;
      bestD = d;
    }
  }
  return best;
}

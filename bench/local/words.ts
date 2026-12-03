// Deterministic synthetic vocabularies and typos for the typo benchmarks (typo-vocab.ts, fuzzy-vocab.ts).
// Words are built from syllables (≥ 5 letters, no trailing "s" so the plural stemmer leaves them alone).

export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ONSETS = 'b c d f g h k l m n p r t v w z br cr st tr ch sh pl gr'.split(' ');
const VOWELS = 'a e i o u ai ea ou io'.split(' ');
const CODAS = ', ,n,r,l,t,m,nd,ck,ng'.split(',').map((c) => c.trim());
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** `n` distinct synthetic words. */
export function syntheticWords(n: number, r = rng(1)): string[] {
  const pick = <T>(a: readonly T[]): T => a[Math.floor(r() * a.length)]!;
  const out = new Set<string>();
  while (out.size < n) {
    let w = '';
    const syl = 2 + Math.floor(r() * 3);
    for (let i = 0; i < syl; i++) w += pick(ONSETS) + pick(VOWELS) + (i === syl - 1 ? pick(CODAS) : '');
    if (w.length >= 5 && !w.endsWith('s')) out.add(w);
  }
  return [...out];
}

/** One random edit (substitute, delete, insert, swap); at the first letter when `first`. */
export function typo(w: string, first: boolean, r: () => number): string {
  const op = Math.floor(r() * 4);
  const p = first ? 0 : Math.floor(r() * w.length);
  const c = LETTERS[Math.floor(r() * 26)]!;
  if (op === 0) return w.slice(0, p) + (c === w[p] ? 'q' : c) + w.slice(p + 1);
  if (op === 1) return w.slice(0, p) + w.slice(p + 1);
  if (op === 2) return w.slice(0, p) + c + w.slice(p);
  return p + 1 < w.length ? w.slice(0, p) + w[p + 1] + w[p] + w.slice(p + 2) : w + c;
}

/** `count` typo queries over `words` (30% at the first letter), none of them a word itself. */
export function typoQueries(words: readonly string[], count: number, r = rng(7)) {
  const set = new Set(words);
  const out: Array<{ q: string; want: string; first: boolean }> = [];
  while (out.length < count) {
    const want = words[Math.floor(r() * words.length)]!;
    const first = r() < 0.3;
    const q = typo(want, first, r);
    if (!set.has(q) && q.length >= 5) out.push({ q, want, first });
  }
  return out;
}

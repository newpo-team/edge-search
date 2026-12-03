import { describe, expect, it } from 'vitest';
import { bestCorrection, boundedDistance, deleteKeys, fuzzyTerms } from '@edge-search/core';

// A small deterministic vocabulary: words, near neighbours, shared prefixes, accents and CJK.
const WORDS = [
  'software', 'softer', 'soft', 'engineer', 'engineering', 'engine', 'kubernetes', 'pharmacist', 'pharmacy',
  'nurse', 'nurses', 'genomics', 'gnomics', 'registered', 'mechanical', 'mechanic', 'café', 'cafe', 'naïve',
  '日本語', '日本', 'ab', 'abc', 'abcd', 'abdc', 'bacd', 'xylophone', 'data', 'date', 'dart', 'darts',
]; // prettier-ignore

function brute(vocab: string[], q: string, max: number): Array<[string, number]> {
  return vocab.map((t): [string, number] => [t, boundedDistance(q, t, max)]).filter(([, d]) => d <= max);
}

function rng(seed: number) {
  let s = seed;
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
}

describe('fuzzyTerms', () => {
  const vocab = [...WORDS].sort();

  it('finds exactly the terms a linear scan finds, with the same distances', () => {
    const queries = ['sofware', 'osftware', 'xoftware', 'oftware', 'enginer', 'kubernets', 'harmacist', 'nurse',
      'gneomics', 'cafe', 'naive', '日本', 'abcd', 'bacd', 'dat', 'a', '', 'zzzzzzzzzzzz']; // prettier-ignore
    for (const q of queries)
      for (const max of [0, 1, 2]) expect(fuzzyTerms(vocab, q, max), `${q} ≤ ${max}`).toEqual(brute(vocab, q, max));
  });

  it('matches a linear scan on random vocabularies and typos', () => {
    const r = rng(42);
    const letters = 'abcdeét';
    const word = () =>
      Array.from({ length: 1 + Math.floor(r() * 8) }, () => letters[Math.floor(r() * letters.length)]).join('');
    const v = [...new Set(Array.from({ length: 400 }, word))].sort();
    for (let i = 0; i < 200; i++) {
      const q = word();
      for (const max of [1, 2]) expect(fuzzyTerms(v, q, max)).toEqual(brute(v, q, max));
    }
  });

  it('counts a swap of adjacent letters as one edit', () => {
    expect(fuzzyTerms(vocab, 'osftware', 1)).toEqual([['software', 1]]);
    expect(fuzzyTerms(vocab, 'bacd', 1).map(([t]) => t)).toEqual(['abcd', 'bacd']);
  });
});

describe('deleteKeys', () => {
  it('holds the word prefix and its deletions with their counts', () => {
    const k = deleteKeys('nurse', 1);
    expect([...k]).toEqual([
      ['nurse', 0],
      ['urse', 1],
      ['nrse', 1],
      ['nuse', 1],
      ['nure', 1],
      ['nurs', 1],
    ]);
    expect(deleteKeys('kubernetes', 0)).toEqual(new Map([['kuberne', 0]]));
    expect(deleteKeys('kubernetes', 2).size).toBe(29);
  });

  it('gives every pair within the budget a shared key (any edit position, incl. the first letter)', () => {
    const pairs: Array<[string, string, number]> = [
      ['software', 'xoftware', 1], ['software', 'oftware', 1], ['software', 'osftware', 1], ['software', 'xyftware', 2],
      ['registered', 'eregistered', 1], ['kubernetes', 'kubernetse', 1], ['engineering', 'enginering', 1],
      ['pharmacist', 'harmacists', 2], ['genomics', 'gneomics', 1], ['café', 'cafe', 1],
    ]; // prettier-ignore
    for (const [a, b, d] of pairs) {
      expect(boundedDistance(a, b, 2), `${a} ~ ${b}`).toBeLessThanOrEqual(d);
      const ka = deleteKeys(a, d);
      const shared = [...deleteKeys(b, d)].some(([k]) => ka.has(k));
      expect(shared, `${a} ~ ${b}`).toBe(true);
    }
  });
});

describe('bestCorrection', () => {
  const c = (term: string, df = 1) => ({ term, df });

  it('prefers fewer edits, then the typed first letter, then more documents', () => {
    expect(bestCorrection('enginer', [c('engineer', 5), c('engineers', 9)])?.term).toBe('engineer');
    expect(bestCorrection('xoftware', [c('software')])).toBeNull();
    expect(bestCorrection('xoftware', [c('software')], { firstLetter: true })?.term).toBe('software');
    expect(bestCorrection('xyftware', [c('software')], { firstLetter: true })?.term).toBe('software');
    expect(bestCorrection('sofware', [c('software', 1), c('xoftware', 50)], { firstLetter: true })?.term).toBe(
      'software',
    );
    // A word under 5 letters never changes its first letter.
    expect(bestCorrection('xata', [c('data')], { firstLetter: true })).toBeNull();
  });
});

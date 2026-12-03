// refreshTerms() rewrites only the vocabulary rows that changed.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SqliteIndex } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

type Note = { id: string; text: string };
const words = ['kubernetes', 'terraform', 'pharmacist', 'radiology', 'underwriter'];

describe('sqlite refreshTerms', () => {
  it('is incremental: unchanged terms are not rewritten, new and vanished ones are', async () => {
    const db = new DatabaseSync(':memory:');
    const ix = new SqliteIndex<Note>({ driver: nodeDriver(db), name: 'n', schema: { id: 'id', fields: { text: {} } } });
    await ix.upsert(Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, text: `${words[i % 5]} shift` })));
    const first = await ix.refreshTerms();
    expect(first.terms).toBe(6);
    const again = await ix.refreshTerms();
    expect(again.terms).toBe(6);
    expect(again.rowsWritten).toBeLessThanOrEqual(1); // terms_at only (node counts changes)
    // a new word, a vanished word, and a big df change
    await ix.upsert([
      { id: 'x1', text: 'cardiology' },
      { id: 'x2', text: 'cardiology' },
    ]);
    await ix.remove(Array.from({ length: 8 }, (_, k) => `n${k * 5 + 4}`)); // every 'underwriter'
    await ix.upsert(Array.from({ length: 40 }, (_, i) => ({ id: `y${i}`, text: 'kubernetes' })));
    const third = await ix.refreshTerms();
    const rows = db.prepare('SELECT term, df FROM n_terms ORDER BY term').all() as Array<{ term: string; df: number }>;
    expect(rows.map((r) => r.term)).toEqual([
      'cardiology',
      'kubernete',
      'pharmacist',
      'radiology',
      'shift',
      'terraform',
    ]);
    expect(rows.find((r) => r.term === 'kubernete')?.df).toBe(48);
    expect(third.terms).toBe(6);
    // typo correction uses the refreshed vocabulary
    expect((await ix.search({ q: 'cardiolgy' })).suggestion).toBe('cardiology');
  });
});

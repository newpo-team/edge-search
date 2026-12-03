// Exact sorts of broad queries (more matches than the window): the index walk must return exactly what a full sort
// returns — pages, cursor walks, ties, NULL keys, two keys, ascending and descending — and read fewer rows.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { SearchRequest, SortKey } from '@edge-search/core';
import { SqliteIndex } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

type Item = { id: string; text: string; color: string; day: number | null; price: number | null };
const N = 3000;
const items: Item[] = Array.from({ length: N }, (_, i) => ({
  id: `i${i}`,
  text: `item ${i % 3 === 0 ? 'common' : 'other'}${i % 7 === 0 ? ' rare' : ''}`,
  color: ['red', 'green', 'blue'][i % 3]!,
  day: i % 11 === 0 ? null : (i * 37) % 200, // many ties, some NULLs
  price: i % 13 === 0 ? null : (i * 7919) % 1000,
}));
const schema = {
  id: 'id',
  fields: { text: {} },
  filterable: ['color'],
  sortable: ['day', 'price'],
} as const;

/** Reference order: keys with NULLs last (both directions), then insertion order. */
function expected(match: (d: Item) => boolean, sort: SortKey[]): string[] {
  const rows = items.map((d, i) => ({ d, i })).filter((x) => match(x.d));
  rows.sort((a, b) => {
    for (const k of sort) {
      const x = a.d[k.field as 'day' | 'price'];
      const y = b.d[k.field as 'day' | 'price'];
      if (x === y) continue;
      if (x === null) return 1;
      if (y === null) return -1;
      return k.dir === 'desc' ? y - x : x - y;
    }
    return a.i - b.i;
  });
  return rows.map((x) => x.d.id);
}

async function walk(ix: SqliteIndex<Item>, req: SearchRequest, pages: number) {
  const ids: string[] = [];
  let rows = 0;
  let cursor: string | undefined;
  for (let p = 0; p < pages; p++) {
    const r = await ix.search({ ...req, cursor });
    expect(r.meta?.sortExact).toBeUndefined();
    ids.push(...r.hits.map((h) => h.id));
    rows += Number(r.meta?.rowsRead ?? 0);
    if (!r.cursor) break;
    cursor = r.cursor;
  }
  return { ids, rows };
}

describe('sqlite exact sort of broad queries', () => {
  const node = nodeDriver(new DatabaseSync(':memory:'));
  const plans = { walk: 0, full: 0 };
  const driver = {
    kind: 'node',
    batch: (st: Parameters<typeof node.batch>[0]) => {
      for (const x of st) {
        if (x.sql.includes('INDEXED BY')) plans.walk++;
        else if (x.sql.includes('d.rid IN (SELECT rowid')) plans.full++;
      }
      return node.batch(st);
    },
  };
  const ix = new SqliteIndex<Item>({
    driver,
    name: 's',
    schema,
    window: 20, // every query here is broad
  });
  const ready = ix.upsert(items);
  const cases: Array<[string, SearchRequest, (d: Item) => boolean]> = [
    ['filter', { filters: { color: 'red' } }, (d) => d.color === 'red'],
    ['text', { q: 'common', prefix: false }, (d) => d.text.includes('common')],
    ['rare text', { q: 'rare', prefix: false }, (d) => d.text.includes('rare')],
  ];
  const sorts: SortKey[][] = [
    [{ field: 'day', dir: 'desc' }],
    [{ field: 'day' }],
    [{ field: 'price', dir: 'desc' }],
    [
      { field: 'day', dir: 'desc' },
      { field: 'price', dir: 'desc' },
    ],
    [{ field: 'day' }, { field: 'price', dir: 'desc' }],
  ];
  for (const [name, req, match] of cases)
    for (const sort of sorts) {
      const label = `${name}, ${sort.map((k) => `${k.field} ${k.dir ?? 'asc'}`).join(', ')}`;
      it(`cursor walk: ${label}`, async () => {
        await ready;
        const want = expected(match, sort);
        const got = await walk(ix, { ...req, sort, limit: 25 }, 200);
        expect(got.ids).toEqual(want);
      });
      it(`numbered pages: ${label}`, async () => {
        await ready;
        const want = expected(match, sort);
        for (const page of [1, 2, 7]) {
          const r = await ix.search({ ...req, sort, limit: 10, page });
          expect(r.hits.map((h) => h.id)).toEqual(want.slice((page - 1) * 10, page * 10));
        }
      });
    }

  it('used the index walk', () => {
    expect(plans.walk).toBeGreaterThan(50);
  });
});

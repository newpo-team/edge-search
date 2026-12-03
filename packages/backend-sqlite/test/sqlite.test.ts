import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { products, runContract, schema, type Product } from '@edge-search/core/testing';
import { SqliteIndex } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

const open = (window?: number, db = new DatabaseSync(':memory:')) =>
  new SqliteIndex<Product>({ driver: nodeDriver(db), name: 'test', schema, window });

runContract('sqlite (node:sqlite)', async (_s, docs) => {
  const ix = open();
  await ix.upsert(docs);
  return ix;
});

// The same contract with a tiny window: every query is "broad", exercising estimates, sampled facets, broad sorts.
runContract('sqlite, window 2', async (_s, docs) => {
  const ix = open(2);
  await ix.upsert(docs);
  return ix;
});

describe('precomputed facets', () => {
  it('a small index keeps counting facets in the window after refreshStats()', async () => {
    const ix = open();
    await ix.upsert(products);
    await ix.refreshStats();
    const first = await ix.search({ facets: ['category'] });
    const again = await ix.search({ facets: ['category'] }); // statsKnown is learned from the first response
    expect(first.facets.category).toEqual({ generator: 5, editor: 1 });
    expect(again.facets).toEqual(first.facets);
    expect(again.facetsExact).toBe(true);
  });
});

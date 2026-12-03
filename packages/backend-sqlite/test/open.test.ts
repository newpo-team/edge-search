// Opening an existing index (a cold isolate) costs one statement when nothing changed.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { products, schema, type Product } from '@edge-search/core/testing';
import type { SqlStatement } from '../src/index.js';
import { SqliteIndex, type SqliteIndexOptions } from '../src/index.js';
import { nodeDriver } from '../src/node.js';

function counted(db: DatabaseSync) {
  const node = nodeDriver(db);
  const log: SqlStatement[][] = [];
  return { log, driver: { kind: 'node', batch: (st: readonly SqlStatement[]) => (log.push([...st]), node.batch(st)) } };
}
const open = (db: DatabaseSync, o: Partial<SqliteIndexOptions<Product>> = {}) => {
  const c = counted(db);
  return { ...c, ix: new SqliteIndex<Product>({ driver: c.driver, name: 'p', schema, ...o }) };
};

describe('sqlite open', () => {
  it('reads one meta statement on an unchanged index, creates new sort indexes once', async () => {
    const db = new DatabaseSync(':memory:');
    await open(db).ix.upsert(products);
    const cold = open(db);
    await cold.ix.search({ q: 'video' });
    expect(cold.log.length).toBe(2); // init (1 statement) + the search
    expect(cold.log[0]!.length).toBe(1);
    expect(cold.log.flat().some((s) => /sqlite_master|CREATE INDEX/.test(s.sql))).toBe(false);
    // fewer sort indexes wanted: nothing to do
    const fewer = open(db, { indexSortable: [] });
    await fewer.ix.search({});
    expect(fewer.log.flat().some((s) => /CREATE INDEX/.test(s.sql))).toBe(false);
    // an index created on an existing table: once
    const none = new DatabaseSync(':memory:');
    await open(none, { indexSortable: [] }).ix.upsert(products);
    const more = open(none);
    await more.ix.search({});
    expect(more.log.flat().filter((s) => /CREATE INDEX/.test(s.sql)).length).toBeGreaterThan(0);
    const again = open(none);
    await again.ix.search({});
    expect(again.log.flat().some((s) => /CREATE INDEX/.test(s.sql))).toBe(false);
    const names = (
      none.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'p_docs_s%'").all() as Array<{
        name: string;
      }>
    ).length;
    expect(names).toBe(schema.sortable!.length);
  });

  it('creates the tables on first use', async () => {
    const c = open(new DatabaseSync(':memory:'));
    expect(await c.ix.count()).toBe(0);
    await c.ix.upsert(products);
    expect(await c.ix.count()).toBe(products.length);
  });
});

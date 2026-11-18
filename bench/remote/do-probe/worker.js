/* global Response */
// Probe: does SQLite in a Durable Object support everything @edge-search/sqlite needs?
import { DurableObject } from 'cloudflare:workers';

export class Probe extends DurableObject {
  run() {
    const sql = this.ctx.storage.sql;
    const out = {};
    const t = (name, q, ...b) => {
      try {
        const c = sql.exec(q, ...b);
        const rows = c.toArray();
        out[name] = { ok: true, rows: rows.slice(0, 3), rowsRead: c.rowsRead, rowsWritten: c.rowsWritten };
      } catch (e) {
        out[name] = { ok: false, error: String(e.message || e) };
      }
    };
    t(
      'fts5',
      `CREATE VIRTUAL TABLE IF NOT EXISTS f USING fts5(t0, kw, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0', prefix='2 3')`,
    );
    t('fts5vocab', `CREATE VIRTUAL TABLE IF NOT EXISTS v USING fts5vocab(f, 'row')`);
    t('trigram', `CREATE VIRTUAL TABLE IF NOT EXISTS tri USING fts5(term, tokenize='trigram')`);
    t(
      'insert',
      `INSERT OR REPLACE INTO f(rowid, t0, kw) SELECT value, 'senior software engineer ' || (value % 7), 'kall k' || (value % 3) FROM json_each(?)`,
      JSON.stringify(Array.from({ length: 2000 }, (_, i) => i + 1)),
    );
    t(
      'match_rank',
      `SELECT rowid, rank FROM f WHERE f MATCH '{t0} : ("engineer" AND "3"*)' AND rank MATCH 'bm25(5.0, 0)' ORDER BY rank LIMIT 5`,
    );
    t('count_all', `SELECT count(*) AS n FROM f WHERE f MATCH 'engineer'`);
    t(
      'window',
      `SELECT count(*) AS n FROM (SELECT rowid FROM f WHERE f MATCH 'engineer' ORDER BY rowid DESC LIMIT 100)`,
    );
    t('kw_not', `SELECT count(*) AS n FROM f WHERE f MATCH '(kw : kall) NOT (kw : k1)'`);
    t('vocab', `SELECT term, doc FROM v WHERE term = 'senior'`);
    t('delete', `DELETE FROM f WHERE rowid = 1`);
    t('trigram_insert', `INSERT INTO tri(term) VALUES ('engineer'), ('engine')`);
    t('trigram_match', `SELECT term FROM tri WHERE tri MATCH 'ngin'`);
    t('json_arrow', `SELECT json('{"a":[1,2]}') -> 'a' ->> 1 AS x`);
    t('materialized_cte', `WITH m AS MATERIALIZED (SELECT 1 AS a) SELECT a FROM m`);
    out.databaseSize = sql.databaseSize;
    return out;
  }
}

export default {
  async fetch(req, env) {
    const stub = env.PROBE.get(env.PROBE.idFromName('probe'));
    return Response.json(await stub.run());
  },
};

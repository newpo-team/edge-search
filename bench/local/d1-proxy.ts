// A local D1 database (Miniflare, workerd's D1: the same rows-read counters as production) usable from Node, for
// cost measurements of query plans: `const { db, dispose } = await localD1()`.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPlatformProxy } from 'wrangler';
import type { D1Like } from '@edge-search/sqlite';

export async function localD1(): Promise<{ db: D1Like; dispose: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'es-d1-'));
  const config = join(dir, 'wrangler.json');
  writeFileSync(
    config,
    JSON.stringify({
      name: 'es-measure',
      compatibility_date: '2026-08-15',
      d1_databases: [{ binding: 'DB', database_name: 'measure', database_id: '00000000-0000-0000-0000-00000000000a' }],
    }),
  );
  const proxy = await getPlatformProxy<{ DB: D1Like }>({ configPath: config, persist: { path: join(dir, 'state') } });
  return {
    db: proxy.env.DB,
    dispose: async () => {
      await proxy.dispose();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

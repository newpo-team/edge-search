/**
 * End-to-end hybrid benchmark on Cloudflare: D1 + Vectorize + Workers AI, with the video-clips example Worker.
 * Creates only `es-bench-hybrid-*` resources; `teardown` deletes them and checks they are gone. Account-specific
 * state (ids, URL, key) stays in bench/.local/hybrid/ (git-ignored); results go to bench/results/hybrid-cloudflare.json.
 *
 *   tsx bench/hybrid/cloudflare.ts setup
 *   tsx bench/hybrid/cloudflare.ts load 20000
 *   tsx bench/hybrid/cloudflare.ts measure
 *   tsx bench/hybrid/cloudflare.ts teardown
 *
 * Status: written, not yet run (no Vectorize measurements yet).
 *
 * Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (Workers Scripts, D1, Vectorize, Workers AI: edit).
 */
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CONCEPTS } from '../../examples/video-clips/src/concepts.ts';
import { judgedSet, JUDGED_OWNER, SAMPLE_QUERIES, rng } from '../../examples/video-clips/src/clips.ts';
import { ndcg } from '../relevance/metrics.ts';

const NAME = 'es-bench-hybrid';
const DB = `${NAME}-db`;
const TEXT = `${NAME}-text`;
const DIR = new URL('../.local/hybrid/', import.meta.url);
const STATE = new URL('state.json', DIR);
const OWNERS = 40;
const MODEL = '@cf/baai/bge-base-en-v1.5';

type State = { dbId?: string; url?: string; key?: string; docs?: number };
const load = async (): Promise<State> => JSON.parse(await readFile(STATE, 'utf8').catch(() => '{}'));
const save = async (s: State) => {
  await mkdir(DIR, { recursive: true });
  await writeFile(STATE, JSON.stringify(s, null, 2));
};

function wrangler(args: string[], input?: string): string {
  return execFileSync('npx', ['wrangler', ...args], {
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    cwd: fileURLToPath(new URL('../../examples/video-clips/', import.meta.url)),
  });
}

async function call(s: State, path: string, body?: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(s.url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${s.key}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text);
    if (attempt >= 3) throw new Error(`${path}: ${res.status} ${text.slice(0, 300)}`);
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
}

async function setup() {
  const s = await load();
  if (!s.dbId) {
    const out = wrangler(['d1', 'create', DB]);
    s.dbId = /"database_id":\s*"([0-9a-f-]+)"|database_id\s*=\s*"([0-9a-f-]+)"/.exec(out)?.slice(1).find(Boolean);
    if (!s.dbId) throw new Error('could not read the D1 id:\n' + out);
    await save(s);
  }
  try {
    wrangler(['vectorize', 'create', TEXT, '--dimensions', '768', '--metric', 'cosine']);
  } catch (e) {
    if (!String((e as { stderr?: string }).stderr).includes('already exists')) throw e;
  }
  // Metadata indexes BEFORE any vector is written (vectors written earlier are not indexed).
  for (const [p, t] of <Array<[string, string]>>[
    ['ownerId', 'string'],
    ['videoId', 'string'],
    ['shotType', 'string'],
    ['duration', 'number'],
  ])
    try {
      wrangler(['vectorize', 'create-metadata-index', TEXT, '--property-name', p, '--type', t]);
    } catch (e) {
      if (!/already exists|duplicate/i.test(String((e as { stderr?: string }).stderr))) throw e;
    }
  const main = fileURLToPath(new URL('../../examples/video-clips/src/index.ts', import.meta.url));
  const config = {
    name: NAME,
    main,
    compatibility_date: '2026-11-01',
    observability: { enabled: false },
    d1_databases: [{ binding: 'DB', database_name: DB, database_id: s.dbId }],
    vectorize: [{ binding: 'CLIPS_TEXT', index_name: TEXT }],
    ai: { binding: 'AI' },
    vars: { EMBED_MODEL: MODEL },
  };
  const cfg = fileURLToPath(new URL('wrangler.json', DIR));
  await writeFile(cfg, JSON.stringify(config, null, 2));
  const out = wrangler(['deploy', '--config', cfg]);
  s.url = /https:\/\/\S+\.workers\.dev/.exec(out)?.[0];
  s.key ??= randomBytes(24).toString('hex');
  wrangler(['secret', 'put', 'BENCH_KEY', '--config', cfg], s.key);
  await save(s);
  console.log('deployed; state in bench/.local/hybrid/state.json');
}

async function loadDocs(total: number) {
  const s = await load();
  const slice = 1000;
  const starts = Array.from({ length: Math.ceil(total / slice) }, (_, i) => i * slice);
  let done = 0;
  let embedMs = 0;
  const t0 = Date.now();
  const worker = async () => {
    for (let st = starts.shift(); st !== undefined; st = starts.shift()) {
      const r = await call(s, `/bench/load?start=${st}&count=${Math.min(slice, total - st)}&owners=${OWNERS}`, {});
      done += r.docs;
      embedMs += r.ms;
      process.stdout.write(`\r${done}/${total} clips`);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  console.log(
    `\nloaded in ${Math.round((Date.now() - t0) / 1000)} s (${Math.round(embedMs / done)} ms per clip, per request)`,
  );
  console.log('judged set:', await call(s, '/bench/judged', {}));
  s.docs = total + judgedSet().clips.length;
  await save(s);
  // Vectorize applies writes asynchronously: wait until every vector is queryable.
  for (let i = 0; i < 120; i++) {
    const st = await call(s, '/bench/status');
    const n = st.vectors.text?.vectorCount ?? 0;
    process.stdout.write(`\rvectors processed: ${n}/${s.docs}`);
    if (n >= s.docs) break;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  console.log();
}

const pct = (a: number[], p: number) => {
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10;
};

async function measure() {
  const s = await load();
  const r = rng(99);
  // Query mix: paraphrased + exact concept queries and the sample queries (with their filters), random owners.
  const texts: Array<{ q: string; kind: string; filters?: Record<string, unknown> }> = [
    ...CONCEPTS.flatMap((c) => [
      ...c.paraphrase.map((q) => ({ q, kind: 'paraphrase' })),
      { q: c.exact, kind: 'exact' },
    ]),
    ...SAMPLE_QUERIES.map((x) => ({ q: x.q, kind: x.kind, filters: x.filters })),
  ];
  const queries = Array.from({ length: 300 }, (_, i) => {
    const t = texts[i % texts.length]!;
    return { ...t, owner: `usr_${Math.floor(r() * OWNERS)}` };
  });
  const modes = { keyword: false, hybrid: {} } as const;
  const lat: Record<string, number[]> = {
    keyword: [],
    hybrid: [],
    'hybrid (query embedding cached)': [],
    'hybrid (embedding computed)': [],
  };
  const parts = { embed: [] as number[], vector: [] as number[], keyword: [] as number[] };
  const client: Record<string, number[]> = { keyword: [], hybrid: [] };
  // warm-up
  for (const m of Object.values(modes))
    await call(s, '/bench/search', { q: 'warm up', filters: { ownerId: 'usr_0' }, hybrid: m });
  for (const q of queries)
    for (const [name, m] of Object.entries(modes)) {
      const c0 = performance.now();
      const res = await call(s, '/bench/search', {
        q: q.q,
        filters: { ownerId: q.owner, ...(q.filters ?? {}) },
        prefix: false,
        limit: 20,
        facets: ['tags', 'shotType'],
        hybrid: m,
      });
      client[name]!.push(performance.now() - c0);
      lat[name]!.push(res.serverMs);
      if (name === 'hybrid') {
        const sp = res.meta.hybrid.spaces.text;
        lat[sp.cached ? 'hybrid (query embedding cached)' : 'hybrid (embedding computed)']!.push(res.serverMs);
        if (!sp.cached) parts.embed.push(sp.embedMs);
        parts.vector.push(sp.ms - (sp.embedMs ?? 0));
        parts.keyword.push(res.meta.hybrid.keyword.ms);
      }
    }
  const latency = Object.fromEntries(
    Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: pct(v, 50), p95: pct(v, 95) }]),
  );
  const breakdown = Object.fromEntries(
    Object.entries(parts).map(([k, v]) => [k, { p50: pct(v, 50), p95: pct(v, 95) }]),
  );
  const clientLat = Object.fromEntries(
    Object.entries(client).map(([k, v]) => [k, { p50: pct(v, 50), p95: pct(v, 95) }]),
  );
  console.table(latency);
  console.table(breakdown);

  // Relevance on the real stack (Vectorize ANN): the judged set lives under its own owner in the same index.
  const { queries: judged } = judgedSet();
  const rel: Record<string, Record<string, number[]>> = {};
  for (const j of judged)
    for (const [name, m] of Object.entries({ keyword: false, vector: { mode: 'vector' }, hybrid: {} })) {
      const res = await call(s, '/bench/search', {
        q: j.q,
        filters: { ownerId: JUDGED_OWNER },
        prefix: false,
        limit: 10,
        fields: [],
        hybrid: m,
      });
      ((rel[name] ??= {})[j.kind] ??= []).push(ndcg(res.ids, j.rel, 10));
    }
  const mean = (a: number[]) => Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 1000) / 1000;
  const relevance = Object.fromEntries(
    Object.entries(rel).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).map(([kk, a]) => [kk, mean(a)]))]),
  );
  console.table(relevance);
  const stats = await call(s, '/bench/status');
  await writeFile(
    new URL('../results/hybrid-cloudflare.json', import.meta.url),
    JSON.stringify(
      {
        at: new Date().toISOString(),
        model: MODEL,
        docs: stats.docs,
        owners: OWNERS,
        queries: queries.length,
        latencyServerMs: latency,
        breakdownMs: breakdown,
        latencyClientMs: clientLat,
        relevanceNdcg10: relevance,
      },
      null,
      2,
    ),
  );
}

async function teardown() {
  const s = await load();
  const run = (args: string[]) => {
    try {
      console.log(wrangler(args).trim().split('\n').slice(-1)[0]);
    } catch (e) {
      console.log(
        '…',
        String((e as { stderr?: string }).stderr ?? e)
          .split('\n')
          .find((l) => l.trim()) ?? e,
      );
    }
  };
  run(['delete', '--name', NAME, '--force']);
  run(['vectorize', 'delete', TEXT, '--force']);
  run(['d1', 'delete', DB, '--skip-confirmation']);
  const left = [wrangler(['vectorize', 'list']), wrangler(['d1', 'list'])]
    .join('\n')
    .split('\n')
    .filter((l) => l.includes(NAME));
  let worker: string;
  try {
    wrangler(['deployments', 'list', '--name', NAME]);
    worker = 'still exists';
  } catch {
    worker = 'deleted';
  }
  console.log(left.length ? `STILL PRESENT:\n${left.join('\n')}` : 'vectorize + d1: none left', `| worker: ${worker}`);
  if (!left.length && worker === 'deleted') await save({ ...s, dbId: undefined, url: undefined });
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'setup') await setup();
else if (cmd === 'load') await loadDocs(Number(arg ?? 20000));
else if (cmd === 'measure') await measure();
else if (cmd === 'teardown') await teardown();
else console.log('usage: cloudflare.ts setup | load <n> | measure | teardown');

#!/usr/bin/env node
/**
 * es-segments — offline builds and maintenance of a segments index.
 *
 *   es-segments build   --schema schema.json --name jobs --target <dir|https://…> --input docs.ndjson[.gz]|-
 *                       [--segment-docs 5000000] [--spill-dir /tmp/x] [--dedupe] [--no-attach --metas out.json]
 *   es-segments attach  --schema … --name … --target … --metas a.json [b.json …] [--dedupe]
 *   es-segments compact --schema … --name … --target … [--merge-factor 10] [--max-docs N]
 *   es-segments merge   --schema … --name … --target … --all [--max-segment-docs 16000000]
 *   es-segments gc      --schema … --name … --target … [--keep 3] [--grace-ms 3600000]
 *   es-segments info    --schema … --name … --target …
 *
 * Targets: a local directory, or the URL of a Worker mounting `handleStoreRequest` (token from ES_STORE_TOKEN).
 *
 * @module
 */
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { deflateRawSync } from 'node:zlib';
import type { Doc, SearchSchema } from '@edge-search/core';
import type { SegmentMeta } from '../src/format.js';
import { mergeSegments } from '../src/merge.js';
import { SegmentsIndex } from '../src/segments.js';
import type { SegmentStore } from '../src/store.js';
import { buildSegments } from './build.js';
import { fsStore } from './fs-store.js';
import { httpStore } from './http-store.js';

function args(argv: string[]): { cmd: string; flags: Map<string, string[]> } {
  const flags = new Map<string, string[]>();
  let key = '';
  for (const a of argv.slice(1)) {
    if (a.startsWith('--')) {
      key = a.slice(2);
      if (!flags.has(key)) flags.set(key, []);
    } else if (key) flags.get(key)!.push(a);
  }
  return { cmd: argv[0] ?? 'help', flags };
}

export function targetStore(t: string): SegmentStore {
  if (/^https?:\/\//.test(t)) return httpStore({ url: t, token: process.env.ES_STORE_TOKEN });
  return fsStore(t);
}

export async function* ndjson(path: string): AsyncGenerator<Doc> {
  let input: NodeJS.ReadableStream = path === '-' ? process.stdin : createReadStream(path);
  if (path.endsWith('.gz')) input = input.pipe(createGunzip());
  let n = 0;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    n++;
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line) as Doc;
    } catch (e) {
      throw new Error(`${path}:${n}: ${(e as Error).message}`, { cause: e });
    }
  }
}

export async function main(argv: string[]): Promise<void> {
  const { cmd, flags } = args(argv);
  const one = (k: string, d?: string) => flags.get(k)?.[0] ?? d;
  const need = (k: string) => {
    const v = one(k);
    if (!v) throw new Error(`--${k} is required`);
    return v;
  };
  if (cmd === 'help' || cmd === '--help') {
    console.log('usage: es-segments build|attach|compact|merge|gc|info --schema s.json --name n --target dir|url …');
    return;
  }
  const schema = JSON.parse(await readFile(need('schema'), 'utf8')) as SearchSchema;
  const name = need('name');
  const store = targetStore(need('target'));
  const prefix = one('prefix', name)!;
  const ix = new SegmentsIndex({ store, name, schema, prefix, manifestTtlMs: 0, compress: (d) => deflateRawSync(d) });
  const t0 = Date.now();
  const log = (...a: unknown[]) => console.error(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

  if (cmd === 'build') {
    const metas = await buildSegments(ndjson(need('input')), {
      schema,
      store,
      prefix,
      segmentDocs: Number(one('segment-docs', '5000000')),
      spillDir: one('spill-dir'),
      stampBase: Number(one('stamp-base', '0')),
      onProgress: (d, s) => log(`${d} documents, segment ${s}`),
    });
    log(`built ${metas.length} segments, ${metas.reduce((a, m) => a + m.docs, 0)} documents`);
    if (flags.has('metas')) await writeFile(need('metas'), JSON.stringify(metas));
    if (!flags.has('no-attach')) {
      const m = await ix.attach(metas, { dedupe: flags.has('dedupe') });
      log(`attached: generation ${m.generation}, ${m.docs} documents in ${m.segments.length} segments`);
    }
    return;
  }
  if (cmd === 'attach') {
    const metas: SegmentMeta[] = [];
    for (const f of flags.get('metas') ?? []) metas.push(...(JSON.parse(await readFile(f, 'utf8')) as SegmentMeta[]));
    metas.sort((a, b) => a.stampMin - b.stampMin);
    const m = await ix.attach(metas, { dedupe: flags.has('dedupe') });
    log(`attached: generation ${m.generation}, ${m.docs} documents in ${m.segments.length} segments`);
    return;
  }
  if (cmd === 'compact') {
    const r = await ix.compact({
      mergeFactor: Number(one('merge-factor', '10')),
      maxDocs: Number(one('max-docs', String(Number.MAX_SAFE_INTEGER))),
    });
    log(JSON.stringify(r));
    return;
  }
  if (cmd === 'merge') {
    // Merge everything into as few adjacent groups of ≤ max-segment-docs as possible.
    const cap = Number(one('max-segment-docs', '16000000'));
    const m = await ix.manifest(true);
    const oldest = [...m.segments].reverse();
    const groups: string[][] = [];
    let cur: string[] = [];
    let docs = 0;
    for (const s of oldest) {
      const live = s.docs - s.deleted;
      if (cur.length && docs + live > cap) {
        groups.push(cur);
        cur = [];
        docs = 0;
      }
      cur.push(s.id);
      docs += live;
    }
    if (cur.length) groups.push(cur);
    for (const g of groups) {
      if (g.length < 2 && !flags.has('rewrite')) continue;
      log(`merging ${g.length} segments…`);
      log(`→ ${await mergeSegments(ix, g, { compress: (d) => deflateRawSync(d), budget: 64 << 20 })}`);
    }
    return;
  }
  if (cmd === 'gc') {
    log(JSON.stringify(await ix.gc({ keep: Number(one('keep', '3')), graceMs: Number(one('grace-ms', '3600000')) })));
    return;
  }
  if (cmd === 'info') {
    const m = await ix.manifest(true);
    console.log(
      JSON.stringify(
        {
          generation: m.generation,
          docs: m.docs,
          segments: m.segments.map((s) => ({
            id: s.id,
            docs: s.docs,
            deleted: s.deleted,
            stamps: [s.stampMin, s.stampMax],
            bytes: Object.values(s.sizes).reduce((a, b) => a + b, 0),
          })),
        },
        null,
        2,
      ),
    );
    return;
  }
  throw new Error(`unknown command ${cmd}`);
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/es-segments');
if (isMain)
  main(process.argv.slice(2)).catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });

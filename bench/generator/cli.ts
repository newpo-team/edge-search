/**
 * Writes a synthetic job corpus as (gzipped) NDJSON, streaming, in constant memory.
 *
 *   node --experimental-strip-types bench/generator/cli.ts --count 100000 --out bench/data/jobs-100k.ndjson.gz
 *   node --experimental-strip-types bench/generator/cli.ts --count 10000 --parts 10 --out bench/data/part  # part-0000.ndjson.gz …
 */
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { once } from 'node:events';
import { createGzip } from 'node:zlib';
import { jobs } from './jobs.ts';

const arg = (k: string, d?: string) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const count = Number(arg('count', '1000'));
const seed = Number(arg('seed', '1'));
const parts = Number(arg('parts', '1'));
const out = arg('out', 'bench/data/jobs.ndjson.gz')!;

async function write(path: string, start: number, n: number) {
  await mkdir(dirname(path), { recursive: true });
  const gz = path.endsWith('.gz');
  const file = createWriteStream(path);
  const sink = gz ? createGzip({ level: 6 }) : null;
  if (sink) sink.pipe(file);
  const w = sink ?? file;
  let buf = '';
  for (const j of jobs({ seed, start, count: n })) {
    buf += JSON.stringify(j) + '\n';
    if (buf.length > 1 << 20) {
      if (!w.write(buf)) await once(w, 'drain');
      buf = '';
    }
  }
  w.end(buf);
  await once(file, 'close');
}

const per = Math.ceil(count / parts);
for (let p = 0; p < parts; p++) {
  const start = p * per;
  const n = Math.min(per, count - start);
  if (n <= 0) break;
  const path = parts === 1 ? out : `${out}-${String(p).padStart(4, '0')}.ndjson.gz`;
  await write(path, start, n);
  process.stderr.write(`wrote ${path} (${n} docs)\n`);
}

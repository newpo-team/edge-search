// Peak memory of memory-index snapshot loads and saves, v2 (one JSON object) vs v3 (streamed NDJSON).
//
// For each operation, finds the smallest V8 old-space limit (--max-old-space-size) it completes under — the peak
// heap it needs, which is what decides whether it fits in a 128 MB Workers isolate — by bisection over child
// processes (memory-peak-child.ts). Also reports the retained index size (heap after GC).
//
//   pnpm tsx bench/local/memory-peak.ts [docs=20000]
//
// Light: one child at a time, a few seconds each.
import { spawnSync } from 'node:child_process';
import { createWriteStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { gzip, gzipStream, ndjsonStream } from '@edge-search/core';
import { MemoryIndex } from '@edge-search/memory';
import { jobs, jobSchema, type Job } from '../generator/jobs.ts';

const CHILD = fileURLToPath(new URL('./memory-peak-child.ts', import.meta.url));

/** Writes the v2 and v3 snapshots of `n` generated jobs to a temp dir. */
export async function prepare(n: number): Promise<{ dir: string; v2: string; v3: string; v2MB: number; v3MB: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'edge-search-peak-'));
  const ix = new MemoryIndex<Job>('jobs', jobSchema, '1', jobs({ count: n }));
  ix.searchSync({ limit: 1 });
  const v2 = join(dir, 'v2.json.gz');
  const v2bytes = await gzip(JSON.stringify(ix.toSnapshot()));
  writeFileSync(v2, v2bytes);
  const v3 = join(dir, 'v3.ndjson.gz');
  let v3bytes = 0;
  await ndjsonStream(ix.snapshotLines())
    .pipeThrough(gzipStream())
    .pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(c, ctl) {
          v3bytes += c.byteLength;
          ctl.enqueue(c);
        },
      }),
    )
    .pipeTo(Writable.toWeb(createWriteStream(v3)) as WritableStream<Uint8Array>);
  return { dir, v2, v3, v2MB: v2bytes.byteLength / 2 ** 20, v3MB: v3bytes / 2 ** 20 };
}

/** Runs one operation under a heap limit; null when it ran out of memory. */
export function run(mode: string, file: string, heapMB: number): { indexMB: number; externalMB?: number } | null {
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--expose-gc', `--max-old-space-size=${heapMB}`, CHILD, mode, file],
    { encoding: 'utf8', cwd: fileURLToPath(new URL('../..', import.meta.url)), maxBuffer: 1 << 20 },
  );
  const line = r.stdout.trim().split('\n').at(-1) ?? '';
  if (r.status === 0 && line.startsWith('{')) return JSON.parse(line) as { indexMB: number };
  if (/heap out of memory|Allocation failed|OOM/i.test(r.stderr)) return null;
  throw new Error(`${mode} @ ${heapMB} MB failed unexpectedly (${r.status}):\n${r.stderr.slice(-2000)}`);
}

/** Smallest heap limit (MB, ±step) the operation completes under. */
export function minHeap(mode: string, file: string, lo = 8, hi = 1024, step = 2): number {
  if (!run(mode, file, hi)) throw new Error(`${mode} does not fit in ${hi} MB`);
  while (hi - lo > step) {
    const mid = Math.round((lo + hi) / 2);
    if (run(mode, file, mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const n = Number(process.argv[2] ?? 20_000);
  const p = await prepare(n);
  try {
    const out: Record<string, unknown> = {
      docs: n,
      v2SnapshotMB: +p.v2MB.toFixed(1),
      v3SnapshotMB: +p.v3MB.toFixed(1),
    };
    const index = run('v3-load', p.v3, 1024)!;
    out.indexMB = +index.indexMB.toFixed(1);
    out['v2-load external MB'] = +run('v2-load', p.v2, 1024)!.externalMB!.toFixed(1);
    for (const mode of ['v2-load', 'v3-load', 'v2-save', 'v3-save'])
      out[`${mode} min heap MB`] = minHeap(mode, mode.startsWith('v2-load') ? p.v2 : p.v3);
    console.log(JSON.stringify(out, null, 2));
  } finally {
    rmSync(p.dir, { recursive: true, force: true });
  }
}

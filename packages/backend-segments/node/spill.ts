/**
 * Postings spill runs in temporary files (bounded-memory offline builds).
 *
 * @module
 */
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { SpillRun, SpillStore } from '../src/builder.js';

export function fileSpill(dir: string): SpillStore {
  let n = 0;
  return {
    async create() {
      await mkdir(dir, { recursive: true });
      const file = join(dir, `run-${process.pid}-${Date.now()}-${n++}.bin`);
      const ws = createWriteStream(file);
      return {
        async write(b) {
          if (!ws.write(b)) await new Promise((r) => ws.once('drain', r));
        },
        async close(): Promise<SpillRun> {
          await new Promise<void>((r, j) => ws.end((e?: Error | null) => (e ? j(e) : r())));
          return {
            async *read() {
              for await (const c of createReadStream(file, { highWaterMark: 1 << 20 }))
                yield new Uint8Array(c as Buffer);
            },
            remove: () => rm(file, { force: true }),
          };
        },
      };
    },
  };
}

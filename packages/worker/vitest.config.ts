import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  plugins: [cloudflareTest({ wrangler: { configPath: './wrangler.test.jsonc' } })],
  resolve: {
    alias: {
      '@edge-search/core/testing': src('../core/testing/contract.ts'),
      '@edge-search/core': src('../core/src/index.ts'),
      '@edge-search/memory': src('../backend-memory/src/index.ts'),
      '@edge-search/sqlite': src('../backend-sqlite/src/index.ts'),
      '@edge-search/sharded': src('../backend-sharded/src/index.ts'),
      '@edge-search/hybrid': src('../hybrid/src/index.ts'),
      '@edge-search/segments': src('../backend-segments/src/index.ts'),
    },
  },
  test: { include: ['test/**/*.test.ts'], testTimeout: 120_000 },
});

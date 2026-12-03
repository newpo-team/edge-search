// Scoped API keys and rate limits: unit tests with fake limiters, then the HTTP API with Miniflare's Rate Limiting
// binding (RL_TEST: 3 requests per 60 s) and the keys of wrangler.test.jsonc.
import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { products } from '@edge-search/core/testing';
import { authenticate, authorize, rateLimit, type RateLimiterLike } from '../src/auth.js';
import type { SearchWorkerEnv } from '../src/config.js';

const bearer = (key: string) => new Request('https://x.test/', { headers: { authorization: `Bearer ${key}` } });
const call = (path: string, key?: string, init: RequestInit = {}) =>
  SELF.fetch(`https://search.test${path}`, {
    ...init,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
  });

function counter(limit: number): RateLimiterLike & { keys: string[] } {
  const n = new Map<string, number>();
  const keys: string[] = [];
  return {
    keys,
    async limit({ key }) {
      keys.push(key);
      n.set(key, (n.get(key) ?? 0) + 1);
      return { success: n.get(key)! <= limit };
    },
  };
}

describe('auth (unit)', () => {
  const env: SearchWorkerEnv = {
    SEARCH_ADMIN_KEYS: 'a1',
    SEARCH_KEYS: 's1, s2',
    SEARCH_API_KEYS: JSON.stringify([
      { key: 'jobs-rw', name: 'jobs-rw', indexes: ['jobs'], ops: ['read', 'write'], rateLimit: 'RL_KEY' },
      { key: 'reader' },
    ]),
  };

  it('keeps legacy keys: admin does everything, search keys read', async () => {
    const admin = await authenticate(bearer('a1'), env);
    for (const op of ['read', 'write', 'admin'] as const) expect(() => authorize(admin, op, 'any')).not.toThrow();
    const search = await authenticate(bearer('s2'), env);
    expect(() => authorize(search, 'read', 'any')).not.toThrow();
    expect(() => authorize(search, 'write', 'any')).toThrow(/cannot write/);
    expect(await authenticate(bearer('nope'), env)).toBeNull();
    expect(await authenticate(new Request('https://x.test/'), env)).toBeNull();
    expect(() => authorize(null, 'read')).toThrow(/missing or invalid/);
  });

  it('scopes keys to indexes and operations (default read)', async () => {
    const rw = await authenticate(bearer('jobs-rw'), env);
    expect(() => authorize(rw, 'write', 'jobs')).not.toThrow();
    expect(() => authorize(rw, 'read', 'products')).toThrow(/index products/);
    expect(() => authorize(rw, 'admin', 'jobs')).toThrow(/cannot admin/);
    const reader = await authenticate(bearer('reader'), env);
    expect(() => authorize(reader, 'read', 'whatever')).not.toThrow();
    expect(() => authorize(reader, 'write', 'whatever')).toThrow(/cannot write/);
  });

  it('accepts SHA-256 digests instead of plain keys and rejects bad configs', async () => {
    const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('secret')))]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const e2 = { SEARCH_API_KEYS: JSON.stringify([{ sha256: digest, indexes: ['x'] }]) };
    const who = await authenticate(bearer('secret'), e2);
    expect(who?.name).toBe(digest.slice(0, 12));
    expect([...who!.indexes!]).toEqual(['x']);
    await expect(authenticate(bearer('k'), { SEARCH_API_KEYS: '{oops' })).rejects.toThrow(/JSON array/);
    await expect(authenticate(bearer('k'), { SEARCH_API_KEYS: '[{"ops":["read"]}]' })).rejects.toThrow(/key or sha256/);
    await expect(authenticate(bearer('k'), { SEARCH_API_KEYS: '[{"key":"k","ops":["delete"]}]' })).rejects.toThrow(
      /ops/,
    );
  });

  it('rate-limits per key, per IP for anonymous calls, and fails closed on a missing binding', async () => {
    const RL_KEY = counter(2);
    const RL_ANON = counter(1);
    const RL_ALL = counter(100);
    const e = { ...env, RL_KEY, RL_ANON, RL_ALL };
    const config = { indexes: {}, rateLimits: { keys: 'RL_ALL', anonymous: 'RL_ANON' } };
    const rw = await authenticate(bearer('jobs-rw'), e);
    const req = new Request('https://x.test/', { headers: { 'cf-connecting-ip': '192.0.2.7' } });
    await rateLimit(rw, req, e, config);
    await rateLimit(rw, req, e, config);
    await expect(rateLimit(rw, req, e, config)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
    expect(RL_KEY.keys).toEqual(['key:jobs-rw', 'key:jobs-rw', 'key:jobs-rw']);
    // Keys without their own binding use rateLimits.keys.
    await rateLimit(await authenticate(bearer('reader'), e), req, e, config);
    expect(RL_ALL.keys).toHaveLength(1);
    await rateLimit(null, req, e, config);
    await expect(rateLimit(null, req, e, config)).rejects.toMatchObject({ status: 429 });
    expect(RL_ANON.keys).toEqual(['ip:192.0.2.7', 'ip:192.0.2.7']);
    // No configured limit: nothing counted. A named binding that doesn't exist: 500.
    await rateLimit(null, req, e, { indexes: {} });
    await expect(rateLimit(rw, req, env, config)).rejects.toMatchObject({ status: 500, code: 'not_configured' });
  });
});

describe('auth over HTTP', () => {
  it('scoped keys see and use only their indexes and operations', async () => {
    expect((await call('/v1/indexes/products/search?q=video', 'products-reader')).status).toBe(200);
    expect((await call('/v1/indexes/products/search?q=video', 'hashed-key')).status).toBe(200);
    const other = await call('/v1/indexes/sharded/search?q=video', 'products-reader');
    expect(other.status).toBe(403);
    const list = (await (await call('/v1/indexes', 'products-reader')).json()) as { indexes: Array<{ name: string }> };
    expect(list.indexes.map((i) => i.name)).toEqual(['products']);
    const body = JSON.stringify([{ ...products[0]!, id: 'scoped-1' }]);
    expect((await call('/v1/indexes/products/documents', 'products-reader', { method: 'POST', body })).status).toBe(
      403,
    );
    expect((await call('/v1/indexes/sharded/documents', 'sharded-writer', { method: 'POST', body })).status).toBe(200);
    expect((await call('/v1/indexes/sharded/stats', 'sharded-writer')).status).toBe(403); // admin operation
    expect((await call('/v1/indexes/products/documents', 'sharded-writer', { method: 'POST', body })).status).toBe(403);
    // Legacy keys work as before.
    expect((await call('/v1/indexes/sharded/stats', 'admin-key-1')).status).toBe(200);
    expect((await call('/v1/indexes/sharded/documents', 'search-key', { method: 'POST', body })).status).toBe(403);
    // Public index: anonymous and unknown keys search; a scoped key without access to it searches anonymously too.
    expect((await call('/v1/indexes/catalog/search?q=video')).status).not.toBe(401);
  });

  it('returns 429 once a key is over its Rate Limiting binding', async () => {
    // RL_TEST allows 3 per 60 s window; a window boundary during the test can reset the count once.
    const codes: number[] = [];
    for (let i = 0; i < 8 && codes.filter((c) => c === 429).length < 2; i++)
      codes.push((await call('/v1/indexes/products/search?q=video', 'limited-key')).status);
    expect(codes.filter((c) => c === 429).length).toBe(2);
    expect(codes.filter((c) => c === 200).length).toBeGreaterThanOrEqual(3);
    expect(codes.filter((c) => c === 200).length).toBeLessThanOrEqual(6);
    expect(codes.slice(0, 3)).toEqual([200, 200, 200]);
    const over = await call('/v1/indexes/products/search?q=video', 'limited-key');
    if (over.status === 429)
      expect(((await over.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    // Other keys are counted separately.
    expect((await call('/v1/indexes/products/search?q=video', 'search-key')).status).toBe(200);
  });
});

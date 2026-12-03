/**
 * API keys: who may call which index with which operations, and how often.
 *
 * Keys come from secrets, as before:
 * - `SEARCH_ADMIN_KEYS` (comma-separated): every operation on every index;
 * - `SEARCH_KEYS` (comma-separated): read operations on every index;
 * - `SEARCH_API_KEYS` (JSON array of {@link ApiKeySpec}): scoped keys — named indexes, chosen operations, a rate limit.
 *
 * Rate limits use Cloudflare's Workers Rate Limiting binding (`ratelimits` in wrangler config, limit per 10 or 60 s,
 * counted per Cloudflare location, eventually consistent — a guard against abuse, not exact quotas).
 *
 * @module
 */
import type { SearchWorkerConfig, SearchWorkerEnv } from './config.js';

/** What a key may do. `read`: search, fetch documents, list indexes. `write`: upsert, delete, ingest.
 * `admin`: stats, maintenance, export, snapshot. */
export type Operation = 'read' | 'write' | 'admin';

export const OPERATIONS: readonly Operation[] = ['read', 'write', 'admin'];

/** One scoped key in `SEARCH_API_KEYS`. */
export interface ApiKeySpec {
  /** The key itself… */
  key?: string;
  /** …or its SHA-256 digest, hex (keeps the plain key out of the config). One of the two is required. */
  sha256?: string;
  /** Name for logs and the rate-limit counter (default: the first 12 hex digits of the key's SHA-256). */
  name?: string;
  /** Indexes the key may use (default: all). */
  indexes?: string[];
  /** Operations allowed (default `['read']`). */
  ops?: Operation[];
  /** Rate Limiting binding counting this key's requests (default: `rateLimits.keys` of the worker config). */
  rateLimit?: string;
}

/** An authenticated caller. */
export interface Principal {
  name: string;
  ops: ReadonlySet<Operation>;
  /** null = every index */
  indexes: ReadonlySet<string> | null;
  rateLimit?: string;
}

/** The slice of a Rate Limiting binding the worker uses. */
export interface RateLimiterLike {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}

export class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Entry {
  digest: Uint8Array;
  principal: Principal;
}

const cache = new Map<string, Promise<Entry[]>>();

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}

const list = (s: string | undefined) =>
  (s ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

/** Parses (once per distinct secret values) every configured key into digests and principals. */
function entries(env: SearchWorkerEnv): Promise<Entry[]> {
  const raw = [env.SEARCH_ADMIN_KEYS ?? '', env.SEARCH_KEYS ?? '', env.SEARCH_API_KEYS ?? ''];
  const id = JSON.stringify(raw);
  let p = cache.get(id);
  if (!p) {
    p = build(raw[0]!, raw[1]!, raw[2]!);
    p.catch(() => cache.delete(id));
    if (cache.size > 8) cache.clear();
    cache.set(id, p);
  }
  return p;
}

async function build(admin: string, search: string, scoped: string): Promise<Entry[]> {
  const out: Entry[] = [];
  const add = async (key: string, principal: Omit<Principal, 'name'> & { name?: string }) => {
    const digest = await sha256(key);
    out.push({ digest, principal: { ...principal, name: principal.name ?? hex(digest).slice(0, 12) } });
  };
  for (const k of list(admin)) await add(k, { ops: new Set(OPERATIONS), indexes: null });
  for (const k of list(search)) await add(k, { ops: new Set(['read']), indexes: null });
  if (scoped.trim()) {
    let specs: unknown;
    try {
      specs = JSON.parse(scoped);
    } catch {
      throw new AuthError(500, 'invalid_config', 'SEARCH_API_KEYS must be a JSON array');
    }
    if (!Array.isArray(specs)) throw new AuthError(500, 'invalid_config', 'SEARCH_API_KEYS must be a JSON array');
    for (const [i, s] of (specs as ApiKeySpec[]).entries()) {
      const bad = (why: string) => new AuthError(500, 'invalid_config', `SEARCH_API_KEYS[${i}]: ${why}`);
      if (!s || typeof s !== 'object') throw bad('expected an object');
      const ops = s.ops ?? ['read'];
      if (!Array.isArray(ops) || ops.some((o) => !OPERATIONS.includes(o)))
        throw bad('ops must be read / write / admin');
      if (s.indexes !== undefined && !Array.isArray(s.indexes)) throw bad('indexes must be a list');
      const principal = {
        ...(s.name ? { name: String(s.name) } : {}),
        ops: new Set(ops),
        indexes: s.indexes ? new Set(s.indexes.map(String)) : null,
        ...(s.rateLimit ? { rateLimit: String(s.rateLimit) } : {}),
      };
      if (typeof s.key === 'string' && s.key) await add(s.key, principal);
      else if (typeof s.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(s.sha256)) {
        const digest = unhex(s.sha256.toLowerCase());
        out.push({ digest, principal: { ...principal, name: principal.name ?? s.sha256.slice(0, 12).toLowerCase() } });
      } else throw bad('needs key or sha256 (64 hex digits)');
    }
  }
  return out;
}

/**
 * The caller behind `Authorization: Bearer <key>`, or null (no header, or a key that matches nothing — then only
 * public searches work, as anonymous calls). Keys are compared as SHA-256 digests in constant time (every configured key is compared).
 */
export async function authenticate(req: Request, env: SearchWorkerEnv): Promise<Principal | null> {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '');
  if (!m) return null;
  const p = await sha256(m[1]!.trim());
  let found: Principal | null = null;
  for (const e of await entries(env)) {
    let diff = 0;
    for (let i = 0; i < 32; i++) diff |= e.digest[i]! ^ p[i]!;
    if (diff === 0 && !found) found = e.principal;
  }
  return found;
}

/** Throws unless `who` may run `op` on `index` (undefined index: an index-independent call like listing). */
export function authorize(who: Principal | null, op: Operation, index?: string): Principal {
  if (!who) throw new AuthError(401, 'unauthorized', 'missing or invalid API key');
  if (!who.ops.has(op)) throw new AuthError(403, 'forbidden', `this key cannot ${op}`);
  if (index !== undefined && who.indexes && !who.indexes.has(index))
    throw new AuthError(403, 'forbidden', `this key cannot use index ${index}`);
  return who;
}

/** Whether `who` may see index `name` in listings. */
export const canSee = (who: Principal, name: string): boolean => !who.indexes || who.indexes.has(name);

/**
 * Counts one request against a Rate Limiting binding: the key's own (or `rateLimits.keys`), or for anonymous public
 * searches `rateLimits.anonymous`, keyed by the client IP. Throws 429 when over the limit; no binding configured = no
 * limit. A configured binding name that is missing from the environment is a 500 (fail closed).
 */
export async function rateLimit(
  who: Principal | null,
  req: Request,
  env: SearchWorkerEnv,
  config: SearchWorkerConfig,
): Promise<void> {
  const binding = who ? (who.rateLimit ?? config.rateLimits?.keys) : config.rateLimits?.anonymous;
  if (!binding) return;
  const rl = env[binding] as RateLimiterLike | undefined;
  if (!rl || typeof rl.limit !== 'function')
    throw new AuthError(500, 'not_configured', `rate limit binding ${binding} is missing`);
  const key = who ? `key:${who.name}` : `ip:${req.headers.get('cf-connecting-ip') ?? 'unknown'}`;
  const { success } = await rl.limit({ key });
  if (!success) throw new AuthError(429, 'rate_limited', 'too many requests; slow down');
}

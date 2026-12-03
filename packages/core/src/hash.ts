/**
 * Small, fast, dependency-free string hashes for routing documents to shards and for keyword tokens.
 *
 * @module
 */

/**
 * cyrb53: a 53-bit string hash (good distribution, not cryptographic). From bryc's cyrb53 (public domain or MIT,
 * https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js); see THIRD_PARTY_NOTICES.md.
 */
export function hash53(str: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** The shard (0 … n-1) a document id belongs to. Stable across releases: changing it would move every document. */
export function shardOf(id: string, n: number): number {
  if (n <= 1) return 0;
  return hash53(id) % n;
}

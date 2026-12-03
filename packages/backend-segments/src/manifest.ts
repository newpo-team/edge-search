/**
 * Manifest pointer and immutable manifests. A commit writes `manifest/<gen>-<nonce>.json` and then swaps the
 * `CURRENT` pointer with a conditional put on its etag, so concurrent writers never both win and readers always see
 * one complete generation.
 *
 * @module
 */
import { SearchError } from '@edge-search/core';
import { fromUtf8 } from './bytes.js';
import { emptyManifest, FORMAT, pointerKey, type Manifest } from './format.js';
import type { SegmentStore } from './store.js';

export interface Pointer {
  gen: number;
  key: string;
}

export interface LoadedManifest {
  manifest: Manifest;
  /** Etag of the pointer (null when the index does not exist yet). */
  etag: string | null;
  key: string | null;
}

const MAX_MANIFEST = 16 << 20;

export const nonce = (): string => Math.random().toString(36).slice(2, 8);

export async function loadManifest(
  store: SegmentStore,
  prefix: string,
  name: string,
  fingerprint: string,
): Promise<LoadedManifest> {
  const ptr = await store.getSmall(pointerKey(prefix), 4096);
  if (!ptr) return { manifest: emptyManifest(name, fingerprint), etag: null, key: null };
  const p = JSON.parse(fromUtf8(ptr.bytes)) as Pointer;
  const obj = await store.getSmall(p.key, MAX_MANIFEST);
  if (!obj) throw new SearchError('backend_error', `manifest ${p.key} named by ${pointerKey(prefix)} is missing`);
  const manifest = JSON.parse(fromUtf8(obj.bytes)) as Manifest;
  if (manifest.format !== FORMAT)
    throw new SearchError('schema_mismatch', `segments format ${manifest.format} (this library reads ${FORMAT})`);
  if (manifest.fingerprint !== fingerprint)
    throw new SearchError('schema_mismatch', `index ${name} was built with a different schema`);
  return { manifest, etag: ptr.etag, key: p.key };
}

/** Writes the manifest and swaps the pointer if it still has `etag`. False on a conflict (reload and retry). */
export async function commitManifest(
  store: SegmentStore,
  prefix: string,
  m: Manifest,
  etag: string | null,
): Promise<{ ok: boolean; key: string }> {
  const key = `${prefix}/manifest/${String(m.generation).padStart(10, '0')}-${nonce()}.json`;
  await store.put(key, JSON.stringify(m));
  const ok = await store.putIf(pointerKey(prefix), JSON.stringify({ gen: m.generation, key } satisfies Pointer), etag);
  if (!ok) await store.delete([key]);
  return { ok, key };
}

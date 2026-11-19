/**
 * Ranking boosts (recency decay, numeric field boosts) and geo helpers (geohash cells, distance), shared by every
 * backend so a boosted score or a radius means the same everywhere.
 *
 * @module
 */
import { SearchError } from './errors.js';
import type { ResolvedSchema } from './schema.js';
import type { NearFilter, NumericBoost, RankingOptions, RecencyBoost, SearchRequest } from './types.js';

export const DEFAULT_BOOST_DEPTH = 200;
const MAX_BOOST_DEPTH = 2000;
const UNIT_MS = { ms: 1, s: 1000, days: 86_400_000 } as const;

/** Ranking options validated and with defaults applied. */
export interface ResolvedRanking {
  recency: (Required<Omit<RecencyBoost, 'unit'>> & { unit: RecencyBoost['unit'] }) | null;
  numeric: Array<Required<NumericBoost>>;
  depth: number;
  /** Every field the boosts read. */
  fields: string[];
}

const bad = (m: string): never => {
  throw new SearchError('invalid_request', m);
};
const finite = (v: unknown, what: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) bad(`${what} must be a finite number`);
  return v as number;
};

/**
 * The boosts that apply to a request: the request's `boost`, else the schema's `ranking`; null when none (or
 * `boost: false`). Boost fields must be sortable. `now` is injectable for tests.
 */
export function resolveRanking(
  schema: ResolvedSchema,
  req: Pick<SearchRequest, 'boost'>,
  now: number = Date.now(),
): ResolvedRanking | null {
  const o: RankingOptions | undefined = req.boost === false ? undefined : (req.boost ?? schema.source.ranking);
  if (!o || (!o.recency && !o.numeric?.length)) return null;
  const sortable = (f: unknown, what: string) => {
    if (typeof f !== 'string' || !schema.sortable.has(f))
      throw new SearchError('not_sortable', `${what}: field ${String(f)} must be sortable`);
    return f;
  };
  let recency: ResolvedRanking['recency'] = null;
  if (o.recency) {
    const r = o.recency;
    const unit = r.unit ?? 'ms';
    if (!(unit in UNIT_MS)) bad('recency.unit must be ms, s or days');
    const scale = finite(r.scale, 'recency.scale');
    if (scale <= 0) bad('recency.scale must be > 0');
    const decay = r.decay === undefined ? 0.5 : finite(r.decay, 'recency.decay');
    if (!(decay > 0 && decay < 1)) bad('recency.decay must be between 0 and 1');
    const weight = r.weight === undefined ? 0.5 : finite(r.weight, 'recency.weight');
    if (weight < 0 || weight > 1) bad('recency.weight must be between 0 and 1');
    const curve = r.curve ?? 'exp';
    if (!['exp', 'gauss', 'linear'].includes(curve)) bad('recency.curve must be exp, gauss or linear');
    recency = {
      field: sortable(r.field, 'recency'),
      origin: r.origin === undefined ? now / UNIT_MS[unit] : finite(r.origin, 'recency.origin'),
      unit,
      scale,
      offset: r.offset === undefined ? 0 : Math.max(0, finite(r.offset, 'recency.offset')),
      decay,
      curve,
      weight,
    };
  }
  const numeric = (o.numeric ?? []).map((n) => {
    const modifier = n.modifier ?? 'none';
    if (!['none', 'log1p', 'sqrt'].includes(modifier)) bad('numeric boost modifier must be none, log1p or sqrt');
    const max = n.max === undefined ? 1 : finite(n.max, 'numeric boost max');
    if (max < 0) bad('numeric boost max must be ≥ 0');
    return {
      field: sortable(n.field, 'numeric boost'),
      factor: n.factor === undefined ? 1 : finite(n.factor, 'numeric boost factor'),
      modifier,
      max,
    };
  });
  const depth = Math.min(MAX_BOOST_DEPTH, Math.max(1, Math.floor(o.depth ?? DEFAULT_BOOST_DEPTH)));
  const fields = [...new Set([...(recency ? [recency.field] : []), ...numeric.map((n) => n.field)])];
  return { recency, numeric, depth, fields };
}

/**
 * The request's boosts with the recency origin fixed to `now` (when it defaults to "now"), so every page of a cursor
 * walk — and every shard — scores with the same origin. Returns the value to pass as `boost`.
 */
export function pinRanking(
  schema: ResolvedSchema,
  req: Pick<SearchRequest, 'boost'>,
  now: number,
): RankingOptions | false | undefined {
  if (req.boost === false) return false;
  const o = req.boost ?? schema.source.ranking;
  if (!o?.recency || o.recency.origin !== undefined) return req.boost;
  const unit = o.recency.unit ?? 'ms';
  return { ...o, recency: { ...o.recency, origin: now / UNIT_MS[unit as keyof typeof UNIT_MS] } };
}

/** Recency multiplier for a value (null / non-numeric = oldest: `1 − weight`). */
export function recencyMultiplier(r: NonNullable<ResolvedRanking['recency']>, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1 - r.weight;
  const age = Math.max(0, Math.abs(r.origin - value) - r.offset);
  let d: number;
  if (r.curve === 'linear') d = Math.max(0, 1 - ((1 - r.decay) * age) / r.scale);
  else if (r.curve === 'gauss') d = Math.exp((Math.log(r.decay) * age * age) / (r.scale * r.scale));
  else d = Math.exp((Math.log(r.decay) * age) / r.scale);
  return 1 - r.weight + r.weight * d;
}

/** Numeric boost multiplier: `1 + min(max, factor × modifier(value))`. */
export function numericMultiplier(n: Required<NumericBoost>, value: unknown): number {
  let v = typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
  if (n.modifier === 'log1p') v = Math.log1p(v);
  else if (n.modifier === 'sqrt') v = Math.sqrt(v);
  return 1 + Math.max(0, Math.min(n.max, n.factor * v));
}

/** The combined multiplier for one document, reading boost fields with `get`. */
export function boostMultiplier(r: ResolvedRanking, get: (field: string) => unknown): number {
  let m = r.recency ? recencyMultiplier(r.recency, get(r.recency.field)) : 1;
  for (const n of r.numeric) m *= numericMultiplier(n, get(n.field));
  return m;
}

// ---- geo ------------------------------------------------------------------------------------------------------

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG_EQUATOR = 111.32;
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
/** Geohash precisions indexed for `near` filters (cell ≈ 5000 km … 1.2 km). */
export const GEO_PRECISIONS = [1, 2, 3, 4, 5, 6] as const;

/** Validates a `near` filter against the schema; null when absent. */
export function checkNear(schema: ResolvedSchema, near: NearFilter | undefined): NearFilter | null {
  if (!near) return null;
  if (!schema.source.geo) throw new SearchError('not_filterable', 'near needs schema.geo');
  const lat = finite(near.lat, 'near.lat');
  const lng = finite(near.lng, 'near.lng');
  const radiusKm = finite(near.radiusKm, 'near.radiusKm');
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) bad('near: latitude/longitude out of range');
  if (radiusKm <= 0) bad('near.radiusKm must be > 0');
  return { lat, lng, radiusKm };
}

/** A document's point, or null when it has none (or an invalid one). */
export function pointOf(schema: ResolvedSchema, d: Record<string, unknown>): [number, number] | null {
  const g = schema.source.geo;
  if (!g) return null;
  const lat = d[g.lat];
  const lng = d[g.lng];
  if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return [lat, lng];
}

/** km per degree of longitude at a latitude. */
export const kmPerDegLng = (lat: number): number => KM_PER_DEG_LNG_EQUATOR * Math.cos((lat * Math.PI) / 180);

/**
 * Distance in km with the equirectangular approximation around the query point (error < 0.5% within 500 km at
 * mid latitudes) — the same formula the sqlite backend evaluates in SQL, so both agree on what is "near".
 */
export function distanceKm(near: { lat: number; lng: number }, lat: number, lng: number): number {
  const dy = (lat - near.lat) * KM_PER_DEG_LAT;
  const dx = (lng - near.lng) * kmPerDegLng(near.lat);
  return Math.sqrt(dx * dx + dy * dy);
}

/** SQL expression for the squared distance (km²) of columns `latCol`, `lngCol` from a point (numeric literals inlined). */
export function distance2Sql(near: { lat: number; lng: number }, latCol: string, lngCol: string): string {
  const k = kmPerDegLng(near.lat);
  const dy = `((${latCol} - (${near.lat})) * ${KM_PER_DEG_LAT})`;
  const dx = `((${lngCol} - (${near.lng})) * ${k})`;
  return `(${dy} * ${dy} + ${dx} * ${dx})`;
}

/** Standard geohash of a point at a precision (1–12 characters). */
export function geohash(lat: number, lng: number, precision: number): string {
  let latLo = -90, latHi = 90, lngLo = -180, lngHi = 180; // prettier-ignore
  let out = '';
  let bit = 0;
  let ch = 0;
  let even = true;
  while (out.length < precision) {
    if (even) {
      const mid = (lngLo + lngHi) / 2;
      if (lng >= mid) {
        ch = (ch << 1) | 1;
        lngLo = mid;
      } else {
        ch <<= 1;
        lngHi = mid;
      }
    } else {
      const mid = (latLo + latHi) / 2;
      if (lat >= mid) {
        ch = (ch << 1) | 1;
        latLo = mid;
      } else {
        ch <<= 1;
        latHi = mid;
      }
    }
    even = !even;
    if (++bit === 5) {
      out += BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return out;
}

/** Size of a geohash cell in degrees: [lat, lng]. */
function cellDeg(precision: number): [number, number] {
  const bits = precision * 5;
  const lngBits = Math.ceil(bits / 2);
  const latBits = Math.floor(bits / 2);
  return [180 / 2 ** latBits, 360 / 2 ** lngBits];
}

/** Every geohash cell (at all `GEO_PRECISIONS`) containing a point — indexed as keyword tokens. */
export function geoCells(lat: number, lng: number): string[] {
  const full = geohash(lat, lng, GEO_PRECISIONS[GEO_PRECISIONS.length - 1]!);
  return GEO_PRECISIONS.map((p) => full.slice(0, p));
}

/**
 * Geohash cells covering the bounding box of a circle, at the finest indexed precision that needs ≤ `maxCells`
 * cells. Null when the circle is too large to narrow down (filter by distance alone).
 */
export function coverCells(near: NearFilter, maxCells = 16): string[] | null {
  const dLat = near.radiusKm / KM_PER_DEG_LAT;
  const k = kmPerDegLng(near.lat);
  const dLng = k > 1e-6 ? near.radiusKm / k : 360;
  const lat0 = Math.max(-90, near.lat - dLat);
  const lat1 = Math.min(90, near.lat + dLat);
  if (dLng >= 180) return null;
  for (let i = GEO_PRECISIONS.length - 1; i >= 0; i--) {
    const p = GEO_PRECISIONS[i]!;
    const [cy, cx] = cellDeg(p);
    const ny = Math.floor((lat1 + 90) / cy) - Math.floor((lat0 + 90) / cy) + 1;
    const nx = Math.floor((near.lng + dLng + 180) / cx) - Math.floor((near.lng - dLng + 180) / cx) + 1;
    if (nx * ny > maxCells) continue;
    const cells = new Set<string>();
    for (let y = 0; y < ny; y++)
      for (let x = 0; x < nx; x++) {
        const la = Math.min(89.999999, lat0 + y * cy);
        let lo = near.lng - dLng + x * cx;
        if (lo >= 180) lo -= 360;
        if (lo < -180) lo += 360;
        cells.add(geohash(la, lo, p));
      }
    // Edges of the box (rounding): include the corner cells explicitly.
    for (const la of [lat0, lat1])
      for (let lo of [near.lng - dLng, near.lng + dLng]) {
        if (lo >= 180) lo -= 360;
        if (lo < -180) lo += 360;
        cells.add(geohash(Math.min(89.999999, la), lo, p));
      }
    return [...cells];
  }
  return null;
}

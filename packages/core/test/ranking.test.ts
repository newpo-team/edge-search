import { describe, expect, it } from 'vitest';
import {
  boostMultiplier,
  coverCells,
  distanceKm,
  geoCells,
  geohash,
  numericMultiplier,
  recencyMultiplier,
  resolveRanking,
  resolveSchema,
} from '../src/index.js';

const schema = resolveSchema({
  id: 'id',
  fields: { t: {} },
  sortable: ['day', 'stars'],
  geo: { lat: 'lat', lng: 'lng' },
});

describe('recency boost', () => {
  const r = resolveRanking(schema, {
    boost: { recency: { field: 'day', origin: 100, scale: 10, decay: 0.5, weight: 1 } },
  })!.recency!;
  it('decays to `decay` at offset + scale, for every curve', () => {
    for (const curve of ['exp', 'gauss', 'linear'] as const) {
      const c = { ...r, curve };
      expect(recencyMultiplier(c, 100)).toBeCloseTo(1);
      expect(recencyMultiplier(c, 90)).toBeCloseTo(0.5);
      expect(recencyMultiplier(c, 110)).toBeCloseTo(0.5); // symmetric around origin
    }
    expect(recencyMultiplier({ ...r, curve: 'linear' }, 0)).toBe(0);
    expect(recencyMultiplier({ ...r, offset: 5 }, 95)).toBeCloseTo(1);
  });
  it('weight bounds the effect; missing values count as oldest', () => {
    const w = { ...r, weight: 0.3 };
    expect(recencyMultiplier(w, -1e9)).toBeCloseTo(0.7);
    expect(recencyMultiplier(w, undefined)).toBeCloseTo(0.7);
    expect(recencyMultiplier(w, 'x')).toBeCloseTo(0.7);
  });
  it('defaults origin to now in the field unit', () => {
    const now = Date.UTC(2026, 10, 18);
    const d = resolveRanking(schema, { boost: { recency: { field: 'day', unit: 'days', scale: 30 } } }, now)!.recency!;
    expect(d.origin).toBeCloseTo(now / 86_400_000);
    expect(d.weight).toBe(0.5);
  });
});

describe('numeric boost', () => {
  it('applies modifier, factor and cap', () => {
    const n = { field: 'stars', factor: 1, modifier: 'none' as const, max: 1 };
    expect(numericMultiplier(n, 0.25)).toBe(1.25);
    expect(numericMultiplier(n, 50)).toBe(2);
    expect(numericMultiplier(n, -3)).toBe(1);
    expect(numericMultiplier({ ...n, modifier: 'log1p', max: 10 }, Math.E - 1)).toBeCloseTo(2);
    expect(numericMultiplier({ ...n, modifier: 'sqrt', max: 10, factor: 0.5 }, 16)).toBe(3);
  });
  it('combines boosts multiplicatively', () => {
    const rk = resolveRanking(schema, {
      boost: { recency: { field: 'day', origin: 10, scale: 1, weight: 1 }, numeric: [{ field: 'stars', max: 1 }] },
    })!;
    expect(boostMultiplier(rk, (f) => ({ day: 10, stars: 5 })[f])).toBe(2);
  });
  it('validates fields and ranges', () => {
    expect(() => resolveRanking(schema, { boost: { numeric: [{ field: 't' }] } })).toThrow(/sortable/);
    expect(() => resolveRanking(schema, { boost: { recency: { field: 'day', scale: 0 } } })).toThrow(/scale/);
    expect(() => resolveRanking(schema, { boost: { recency: { field: 'day', scale: 1, weight: 2 } } })).toThrow(
      /weight/,
    );
    expect(resolveRanking(schema, { boost: false })).toBeNull();
    expect(() => resolveSchema({ id: 'id', fields: { t: {} }, ranking: { numeric: [{ field: 'nope' }] } })).toThrow(
      /ranking/,
    );
  });
});

describe('geo', () => {
  it('encodes standard geohashes', () => {
    expect(geohash(57.64911, 10.40744, 11)).toBe('u4pruydqqvj');
    expect(geohash(40.7128, -74.006, 5)).toBe('dr5re');
    expect(geoCells(40.7128, -74.006)).toEqual(['d', 'dr', 'dr5', 'dr5r', 'dr5re', 'dr5reg']);
  });
  it('measures distance (equirectangular, close to great-circle at city scale)', () => {
    expect(distanceKm({ lat: 40.7128, lng: -74.006 }, 39.9526, -75.1652)).toBeGreaterThan(125);
    expect(distanceKm({ lat: 40.7128, lng: -74.006 }, 39.9526, -75.1652)).toBeLessThan(132);
  });
  it('covers the whole radius with cells', () => {
    const near = { lat: 40.7128, lng: -74.006, radiusKm: 30 };
    const cells = coverCells(near)!;
    expect(cells.length).toBeLessThanOrEqual(16 + 4);
    // Every point within the radius falls in a covering cell (sampled on a ring and inside).
    for (let a = 0; a < 360; a += 15)
      for (const f of [0.3, 0.99]) {
        const lat = near.lat + (Math.sin((a * Math.PI) / 180) * near.radiusKm * f) / 110.574;
        const lng =
          near.lng +
          (Math.cos((a * Math.PI) / 180) * near.radiusKm * f) / (111.32 * Math.cos((near.lat * Math.PI) / 180));
        expect(geoCells(lat, lng).some((c) => cells.includes(c))).toBe(true);
      }
    expect(coverCells({ lat: 0, lng: 0, radiusKm: 30000 })).toBeNull();
  });
});

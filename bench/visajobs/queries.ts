/**
 * Deterministic, corpus-derived visajobs benchmark query generator.
 *
 * Produces 1,220 unique realistic queries across all 11 production visajobs query classes,
 * split 70% Dev / 30% Held-Out, plus a deterministic Zipf (alpha=0.9) stream of >= 2,000 queries
 * and an arbitrary-seed unseen query generator for final anti-cheating verification.
 */
import { createHash } from 'node:crypto';
import type { FilterCondition, SearchRequest } from '@edge-search/core';
import { WEB_FACETS, type JobDoc } from './schema.js';

export type QueryClass =
  | 'keyword_broad'
  | 'keyword_rare'
  | 'prefix_typeahead'
  | 'typo'
  | 'synonym'
  | 'filtered_browse'
  | 'faceted'
  | 'sorted'
  | 'geo_distance'
  | 'cursor_deep'
  | 'zero_hit_tail';

export const ALL_QUERY_CLASSES: readonly QueryClass[] = [
  'keyword_broad',
  'keyword_rare',
  'prefix_typeahead',
  'typo',
  'synonym',
  'filtered_browse',
  'faceted',
  'sorted',
  'geo_distance',
  'cursor_deep',
  'zero_hit_tail',
] as const;

export interface VisaBenchQuery {
  id: string;
  kind: QueryClass;
  split: 'dev' | 'heldout' | 'unseen';
  req: SearchRequest;
  /** For `cursor_deep`, number of sequential cursor pages to walk. */
  pages?: number;
}

/** Deterministic PRNG (Mulberry32). */
export function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(arr: readonly T[], rng: () => number): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

function shuffle<T>(arr: readonly T[], rng: () => number): T[] {
  const out = [...arr];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface CorpusStats {
  broadTerms: string[];
  midTerms: string[];
  rareTerms: string[];
  titlePhrases: string[];
  companies: string[];
  states: string[];
  cities: Array<{ city: string; lat: number; lng: number; count: number }>;
  roles: string[];
  socs: string[];
  sponsors: number[];
  tiers: string[];
  pays: string[];
  maxPosted: number;
  minPosted: number;
  salaries: number[];
}

const STOP = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'are',
  'you',
  'your',
  'our',
  'will',
  'all',
  'new',
  'job',
  'inc',
  'llc',
  'corp',
  'usa',
  'remote',
  'hybrid',
  'onsite',
]);

function extractStats(docs: readonly JobDoc[]): CorpusStats {
  const termDf = new Map<string, number>();
  const titleDf = new Map<string, number>();
  const companyDf = new Map<string, number>();
  const stateDf = new Map<string, number>();
  const roleDf = new Map<string, number>();
  const socDf = new Map<string, number>();
  const sponsorDf = new Map<number, number>();
  const tierSet = new Set<string>();
  const paySet = new Set<string>();
  const cityGeo = new Map<string, { lat: number; lng: number; count: number }>();
  const salaries: number[] = [];
  let maxPosted = 0;
  let minPosted = Number.MAX_SAFE_INTEGER;

  for (const d of docs) {
    const words = d.title
      .toLowerCase()
      .replace(/[^a-z0-9\s]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w));
    const seen = new Set<string>();
    for (const w of words) {
      if (!seen.has(w)) {
        seen.add(w);
        termDf.set(w, (termDf.get(w) ?? 0) + 1);
      }
    }
    if (words.length >= 2) {
      const bi = `${words[0]} ${words[1]}`;
      titleDf.set(bi, (titleDf.get(bi) ?? 0) + 1);
    }
    if (d.company && d.company.length >= 3) {
      companyDf.set(d.company, (companyDf.get(d.company) ?? 0) + 1);
    }
    if (d.state) stateDf.set(d.state, (stateDf.get(d.state) ?? 0) + 1);
    if (d.role) roleDf.set(d.role, (roleDf.get(d.role) ?? 0) + 1);
    if (d.soc) socDf.set(d.soc, (socDf.get(d.soc) ?? 0) + 1);
    if (d.sponsor > 0) sponsorDf.set(d.sponsor, (sponsorDf.get(d.sponsor) ?? 0) + 1);
    if (d.tier) tierSet.add(d.tier);
    if (d.pay) paySet.add(d.pay);
    if (d.city && typeof d.lat === 'number' && typeof d.lng === 'number' && Number.isFinite(d.lat)) {
      const cur = cityGeo.get(d.city);
      if (cur) cur.count++;
      else cityGeo.set(d.city, { lat: d.lat, lng: d.lng, count: 1 });
    }
    if (d.posted > 0) {
      if (d.posted > maxPosted) maxPosted = d.posted;
      if (d.posted < minPosted) minPosted = d.posted;
    }
    if (d.salary >= 40_000 && d.salary <= 500_000) salaries.push(d.salary);
  }

  const byDesc = <K>(m: Map<K, number>) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || (String(a[0]) < String(b[0]) ? -1 : 1));
  const sortedTerms = byDesc(termDf);
  const n = Math.max(1, docs.length);
  const broadTerms = sortedTerms
    .filter(([, df]) => df >= Math.max(20, Math.floor(n * 0.005)))
    .slice(0, 120)
    .map(([t]) => t);
  const midTerms = sortedTerms
    .filter(
      ([t, df]) =>
        t.length >= 5 && df >= Math.max(10, Math.floor(n * 0.0005)) && df < Math.max(200, Math.floor(n * 0.01)),
    )
    .slice(0, 300)
    .map(([t]) => t);
  const rareTerms = sortedTerms
    .filter(([t, df]) => t.length >= 5 && df >= 2 && df <= Math.max(25, Math.floor(n * 0.0003)))
    .slice(0, 400)
    .map(([t]) => t);

  const titlePhrases = byDesc(titleDf)
    .slice(0, 250)
    .map(([p]) => p);
  const companies = byDesc(companyDf)
    .slice(0, 300)
    .map(([c]) => c);
  const states = byDesc(stateDf).map(([s]) => s);
  const cities = [...cityGeo.entries()]
    .map(([city, g]) => ({ city, ...g }))
    .sort((a, b) => b.count - a.count || (a.city < b.city ? -1 : 1))
    .slice(0, 150);
  const roles = byDesc(roleDf).map(([r]) => r);
  const socs = byDesc(socDf)
    .slice(0, 120)
    .map(([s]) => s);
  const sponsors = byDesc(sponsorDf)
    .slice(0, 200)
    .map(([s]) => s);

  return {
    broadTerms: broadTerms.length ? broadTerms : ['engineer', 'software', 'manager', 'analyst', 'senior', 'data'],
    midTerms: midTerms.length ? midTerms : broadTerms,
    rareTerms: rareTerms.length ? rareTerms : midTerms.length ? midTerms : broadTerms,
    titlePhrases: titlePhrases.length ? titlePhrases : ['software engineer', 'data scientist', 'product manager'],
    companies: companies.length ? companies : ['google', 'amazon', 'microsoft', 'nvidia'],
    states: states.length ? states : ['CA', 'TX', 'NY', 'WA', 'MA'],
    cities: cities.length
      ? cities
      : [
          { city: 'San Francisco, CA', lat: 37.7749, lng: -122.4194, count: 100 },
          { city: 'New York, NY', lat: 40.7128, lng: -74.006, count: 100 },
          { city: 'Austin, TX', lat: 30.2672, lng: -97.7431, count: 100 },
        ],
    roles: roles.length ? roles : ['software-engineer', 'data-scientist'],
    socs: socs.length ? socs : ['15-1252'],
    sponsors: sponsors.length ? sponsors : [1],
    tiers: [...tierSet].sort(),
    pays: [...paySet].sort(),
    maxPosted: maxPosted || Math.floor(Date.now() / 1000),
    minPosted: minPosted < Number.MAX_SAFE_INTEGER ? minPosted : Math.floor(Date.now() / 1000) - 90 * 86400,
    salaries: salaries.length ? salaries : [100_000, 140_000, 180_000],
  };
}

/** Mutates a word of length >= 5 with 1 edit (transpose, delete, or substitute; ~30% first-letter). */
function mutateTypo(word: string, rng: () => number): string {
  const letters = 'abcdefghiklmnoprstuvwy';
  if (word.length < 5) return word;
  const firstLetter = rng() < 0.3;
  if (firstLetter) {
    const c = word[0]!;
    let alt = pick([...letters], rng);
    if (alt === c) alt = c === 'a' ? 'e' : 'a';
    return alt + word.slice(1);
  }
  const mode = Math.floor(rng() * 3);
  const pos = 1 + Math.floor(rng() * (word.length - 2));
  if (mode === 0) {
    // Adjacent transposition
    return word.slice(0, pos) + word[pos + 1] + word[pos] + word.slice(pos + 2);
  }
  if (mode === 1) {
    // Deletion
    return word.slice(0, pos) + word.slice(pos + 1);
  }
  // Substitution
  const orig = word[pos]!;
  let alt = pick([...letters], rng);
  if (alt === orig) alt = orig === 'e' ? 'i' : 'e';
  return word.slice(0, pos) + alt + word.slice(pos + 1);
}

const SYNONYM_TOKENS = ['swe', 'sde', 'ml', 'pm', 'sre', 'qa', 'ds'] as const;

export interface QuerySeeds {
  nowEpoch: number;
  broadTerms?: Array<{ term: string; df: number }>;
  mediumTerms?: Array<{ term: string; df: number }>;
  rareTerms?: Array<{ term: string; df: number }>;
  zeroHitTerms?: string[];
  topBigrams?: Array<{ phrase: string; df: number }>;
  topTrigrams?: Array<{ phrase: string; df: number }>;
  prefixSeeds?: Array<{ prefix: string; exampleTerm: string; exampleDf: number }>;
  typoSeeds?: Array<{ typo: string; intended: string; intendedDf: number; kind: string }>;
  topCompanies?: Array<{ sponsor: number; company: string; jobs: number }>;
  tailCompanies?: Array<{ sponsor: number; company: string; jobs: number }>;
  geoCities?: Array<{ city: string; lat: number; lng: number; jobs: number }>;
  states?: Array<{ state: string; jobs: number }>;
  roles?: Array<{ role: string; jobs: number }>;
  socs?: Array<{ soc: string; jobs: number }>;
}

function buildQueriesInternal(
  docs: readonly JobDoc[],
  seed: number,
  counts: Record<QueryClass, number>,
  forceSplit?: 'unseen',
  seeds?: QuerySeeds,
): VisaBenchQuery[] {
  const stats = extractStats(docs);
  if (seeds) {
    if (seeds.broadTerms?.length) stats.broadTerms = seeds.broadTerms.map((x) => x.term);
    if (seeds.mediumTerms?.length) stats.midTerms = seeds.mediumTerms.map((x) => x.term);
    if (seeds.rareTerms?.length) stats.rareTerms = seeds.rareTerms.map((x) => x.term);
    if (seeds.topBigrams?.length) {
      stats.titlePhrases = [
        ...seeds.topBigrams.map((x) => x.phrase),
        ...(seeds.topTrigrams?.map((x) => x.phrase) ?? []),
      ];
    }
    if (seeds.topCompanies?.length) {
      stats.companies = [
        ...seeds.topCompanies.map((x) => x.company),
        ...(seeds.tailCompanies?.map((x) => x.company) ?? []),
      ];
      stats.sponsors = [
        ...seeds.topCompanies.map((x) => x.sponsor),
        ...(seeds.tailCompanies?.map((x) => x.sponsor) ?? []),
      ];
    }
    if (seeds.geoCities?.length) {
      stats.cities = seeds.geoCities.map((c) => ({ city: c.city, lat: c.lat, lng: c.lng, count: c.jobs }));
    }
    if (seeds.states?.length) stats.states = seeds.states.map((s) => s.state);
    if (seeds.roles?.length) stats.roles = seeds.roles.map((r) => r.role);
    if (seeds.socs?.length) stats.socs = seeds.socs.map((s) => s.soc);
    if (seeds.nowEpoch) stats.maxPosted = seeds.nowEpoch;
  }
  const rng = makeRng(seed);
  const out: VisaBenchQuery[] = [];
  const seenKey = new Set<string>();

  const push = (kind: QueryClass, req: SearchRequest, idxInClass: number, totalInClass: number, pages?: number) => {
    const key = `${kind}|${JSON.stringify(req)}|${pages ?? 1}`;
    if (seenKey.has(key)) return false;
    seenKey.add(key);
    const split: VisaBenchQuery['split'] =
      forceSplit ?? (idxInClass < Math.floor(totalInClass * 0.7) ? 'dev' : 'heldout');
    out.push({
      id: `${kind}_${String(idxInClass).padStart(4, '0')}`,
      kind,
      split,
      req,
      ...(pages ? { pages } : {}),
    });
    return true;
  };

  const fill = (
    kind: QueryClass,
    target: number,
    make: (attempt: number) => { req: SearchRequest; pages?: number },
  ) => {
    let added = 0;
    for (let attempt = 0; added < target && attempt < target * 15; attempt++) {
      const { req, pages } = make(attempt);
      if (push(kind, req, added, target, pages)) added++;
    }
  };

  // 1. keyword_broad (prefix: false, common terms / title bigrams, mix of /jobs & /api/v1/jobs)
  const broadPool = shuffle([...stats.broadTerms, ...stats.titlePhrases.slice(0, 80)], rng);
  fill('keyword_broad', counts.keyword_broad, (i) => {
    const q = i < broadPool.length ? broadPool[i]! : `${pick(stats.broadTerms, rng)} ${pick(stats.broadTerms, rng)}`;
    const withFacets = i % 2 === 0;
    return {
      req: {
        q,
        prefix: false,
        limit: 25,
        ...(withFacets ? { facets: [...WEB_FACETS], facetLimit: 60 } : {}),
      },
    };
  });

  // 2. keyword_rare (specific 2-3 term titles, real company names, company + title)
  fill('keyword_rare', counts.keyword_rare, (i) => {
    const mode = i % 3;
    let q: string;
    if (mode === 0) {
      q = `${pick(stats.rareTerms, rng)} ${pick(stats.broadTerms.slice(0, 40), rng)}`;
    } else if (mode === 1) {
      const comp = pick(stats.companies, rng)
        .replace(/[^a-zA-Z0-9\s]+/g, ' ')
        .trim();
      q = comp || pick(stats.rareTerms, rng);
    } else {
      const comp = pick(stats.companies.slice(0, 120), rng)
        .replace(/[^a-zA-Z0-9\s]+/g, ' ')
        .trim()
        .split(/\s+/)[0]!;
      q = `${comp} ${pick(stats.midTerms, rng)}`;
    }
    return { req: { q, prefix: false, limit: 25 } };
  });

  // 3. prefix_typeahead (3-6 char real prefixes, prefix: true, limit: 10)
  const seedPrefixes = seeds?.prefixSeeds?.length
    ? shuffle(
        seeds.prefixSeeds.map((p) => p.prefix),
        rng,
      )
    : null;
  const prefixWords = shuffle(
    [...stats.broadTerms, ...stats.midTerms].filter((w) => w.length >= 5),
    rng,
  );
  fill('prefix_typeahead', counts.prefix_typeahead, (i) => {
    const pref = seedPrefixes
      ? seedPrefixes[i % seedPrefixes.length]!
      : (() => {
          const w = prefixWords[i % prefixWords.length]!;
          return w.slice(0, 3 + (i % Math.min(4, w.length - 3)));
        })();
    const q = i % 3 === 0 ? `${pick(stats.broadTerms.slice(0, 30), rng)} ${pref}` : pref;
    return { req: { q, prefix: true, limit: 10 } };
  });

  // 4. typo (verified non-vocab 1/2-edit & first-letter typos, fuzzy on)
  const seedTypos = seeds?.typoSeeds?.length
    ? shuffle(
        seeds.typoSeeds.map((t) => t.typo),
        rng,
      )
    : null;
  const typoWords = shuffle(
    [...stats.broadTerms, ...stats.midTerms].filter((w) => w.length >= 6),
    rng,
  );
  fill('typo', counts.typo, (i) => {
    const bad = seedTypos ? seedTypos[i % seedTypos.length]! : mutateTypo(typoWords[i % typoWords.length]!, rng);
    const q = i % 2 === 0 ? bad : `${bad} ${pick(stats.broadTerms.slice(0, 30), rng)}`;
    return { req: { q, prefix: false, fuzzy: true, limit: 25 } };
  });

  // 5. synonym (swe, sde, ml, pm, sre, qa, ds)
  fill('synonym', counts.synonym, (i) => {
    const syn = SYNONYM_TOKENS[i % SYNONYM_TOKENS.length]!;
    const mode = i % 4;
    const req: SearchRequest = {
      q: mode === 0 ? syn : `${syn} ${pick(stats.broadTerms.slice(0, 40), rng)}`,
      prefix: false,
      limit: 25,
    };
    if (mode === 2) req.filters = { state: pick(stats.states.slice(0, 20), rng) };
    if (mode === 3) req.filters = { remote: pick([0, 1, 2], rng), tier: pick(stats.tiers, rng) };
    return { req };
  });

  // 6. filtered_browse (empty q, single & multi-filter combos matching landing pages, home, tools)
  const salaryCuts = [80_000, 100_000, 120_000, 150_000, 180_000, 200_000];
  const dayCuts = [1, 7, 14, 30];
  fill('filtered_browse', counts.filtered_browse, (i) => {
    const filters: Record<string, FilterCondition> = {};
    const pattern = i % 7;
    if (pattern === 0) {
      filters.state = pick(stats.states.slice(0, 30), rng);
    } else if (pattern === 1) {
      filters.role = pick(stats.roles, rng);
      filters.state = pick(stats.states.slice(0, 25), rng);
    } else if (pattern === 2) {
      filters.tier = { any: [pick(stats.tiers, rng)] };
      filters.remote = pick([0, 1, 2], rng);
    } else if (pattern === 3) {
      filters.city = pick(stats.cities.slice(0, 80), rng).city;
    } else if (pattern === 4) {
      filters.sponsor = pick(stats.sponsors, rng);
      if (i % 14 === 4) filters.soc = pick(stats.socs.slice(0, 40), rng);
    } else if (pattern === 5) {
      filters.salary = { gte: pick(salaryCuts, rng) };
      filters.staffing = 0;
      if (stats.pays.length) filters.pay = pick(stats.pays, rng);
    } else {
      filters.soc = pick(stats.socs, rng);
      filters.posted = { gte: stats.maxPosted - pick(dayCuts, rng) * 86400 };
    }
    return { req: { limit: 25, prefix: false, filters } };
  });

  // 7. faceted (4 WEB_FACETS matching visajobs /jobs prod — D1 caps compound SELECT at 5 = 1 count + 4 facets)
  fill('faceted', counts.faceted, (i) => {
    const facets = [...WEB_FACETS];
    const mode = i % 4;
    if (mode === 0) {
      return {
        req: { q: pick(stats.broadTerms.slice(0, 50), rng), prefix: false, limit: 25, facets, facetLimit: 60 },
      };
    }
    if (mode === 1) {
      return {
        req: {
          q: pick(stats.titlePhrases.slice(0, 100), rng),
          prefix: false,
          limit: 25,
          filters: { state: pick(stats.states.slice(0, 20), rng) },
          facets,
          facetLimit: 60,
        },
      };
    }
    if (mode === 2) {
      return {
        req: {
          limit: 25,
          prefix: false,
          filters: { role: pick(stats.roles, rng), remote: pick([0, 1, 2], rng) },
          facets,
          facetLimit: 60,
        },
      };
    }
    return {
      req: {
        limit: 25,
        prefix: false,
        filters: { tier: pick(stats.tiers, rng) },
        facets,
        facetLimit: 60,
      },
    };
  });

  // 8. sorted (posted desc, salary desc, nst desc, 2-key [nst desc, posted desc])
  fill('sorted', counts.sorted, (i) => {
    const sortVariant = i % 4;
    const sort: SearchRequest['sort'] =
      sortVariant === 0
        ? [{ field: 'posted', dir: 'desc' }]
        : sortVariant === 1
          ? [
              { field: 'nst', dir: 'desc' },
              { field: 'posted', dir: 'desc' },
            ]
          : sortVariant === 2
            ? [{ field: 'salary', dir: 'desc' }]
            : [{ field: 'nst', dir: 'desc' }];
    const withText = i % 3 === 0;
    const req: SearchRequest = {
      limit: sortVariant === 1 && !withText ? 90 : 25,
      prefix: false,
      sort,
    };
    if (withText) {
      req.q = pick(i % 6 === 0 ? stats.broadTerms.slice(0, 40) : stats.titlePhrases.slice(0, 120), rng);
    } else {
      const f = i % 5;
      if (f === 0) req.filters = { state: pick(stats.states.slice(0, 25), rng) };
      else if (f === 1) req.filters = { role: pick(stats.roles, rng) };
      else if (f === 2) req.filters = { role: pick(stats.roles, rng), state: pick(stats.states.slice(0, 20), rng) };
      else if (f === 3) req.filters = { city: pick(stats.cities.slice(0, 60), rng).city };
      else req.filters = { tier: { any: ['strong'] }, remote: pick([0, 1, 2], rng) };
    }
    return { req };
  });

  // 9. geo_distance (near real US cities, radii 16/40/80/160 km, _distance sort & text relevance)
  const radii = [16, 40, 80, 160];
  fill('geo_distance', counts.geo_distance, (i) => {
    const c = stats.cities[i % stats.cities.length]!;
    const radiusKm = radii[Math.floor(i / stats.cities.length) % radii.length]!;
    const mode = i % 4;
    const req: SearchRequest = {
      near: { lat: c.lat, lng: c.lng, radiusKm },
      limit: 25,
      prefix: false,
    };
    if (mode === 0) {
      req.sort = [{ field: '_distance', dir: 'asc' }];
    } else if (mode === 1) {
      req.q = pick(stats.broadTerms.slice(0, 40), rng);
      req.sort = [{ field: '_distance', dir: 'asc' }];
    } else if (mode === 2) {
      req.q = pick(stats.broadTerms.slice(0, 50), rng);
    } else {
      req.filters = { remote: pick([0, 1, 2], rng) };
      req.sort = [{ field: '_distance', dir: 'asc' }];
    }
    return { req };
  });

  // 10. cursor_deep (pages 1-5 on text, browse, sorted, geo)
  fill('cursor_deep', counts.cursor_deep, (i) => {
    const mode = i % 5;
    let req: SearchRequest;
    if (mode === 0) {
      req = { q: pick(stats.broadTerms.slice(0, 30), rng), prefix: false, limit: 25 };
    } else if (mode === 1) {
      req = {
        filters: { state: pick(stats.states.slice(0, 15), rng) },
        sort: [{ field: 'posted', dir: 'desc' }],
        limit: 25,
      };
    } else if (mode === 2) {
      req = {
        filters: { role: pick(stats.roles.slice(0, 20), rng) },
        sort: [
          { field: 'nst', dir: 'desc' },
          { field: 'posted', dir: 'desc' },
        ],
        limit: 25,
      };
    } else if (mode === 3) {
      const c = stats.cities[i % Math.min(30, stats.cities.length)]!;
      req = {
        near: { lat: c.lat, lng: c.lng, radiusKm: 80 },
        sort: [{ field: '_distance', dir: 'asc' }],
        limit: 25,
      };
    } else {
      req = {
        q: pick(stats.titlePhrases.slice(0, 60), rng),
        prefix: false,
        sort: [{ field: 'posted', dir: 'desc' }],
        limit: 25,
      };
    }
    return { req, pages: 5 };
  });

  // 11. zero_hit_tail (>=10% of suite: verified 0-DF terms & impossible/ultra-rare intersections)
  const zeroPool = seeds?.zeroHitTerms?.length ? seeds.zeroHitTerms : ['quantumcomputing', 'unobtanium', 'zxqv7'];
  fill('zero_hit_tail', counts.zero_hit_tail, (i) => {
    const mode = i % 4;
    if (mode === 0) {
      return {
        req: {
          q: `${pick(stats.rareTerms, rng)} ${pick(stats.rareTerms, rng)} ${pick(stats.rareTerms, rng)}`,
          prefix: false,
          fuzzy: false,
          limit: 25,
        },
      };
    }
    if (mode === 1) {
      const z = zeroPool[i % zeroPool.length]!;
      return {
        req: {
          q: i % 8 === 1 ? z : `${pick(stats.broadTerms.slice(0, 40), rng)} ${z}`,
          prefix: false,
          fuzzy: true,
          limit: 25,
        },
      };
    }
    if (mode === 2) {
      return {
        req: {
          q: pick(stats.companies.slice(100), rng)
            .replace(/[^a-zA-Z0-9\s]+/g, ' ')
            .trim(),
          prefix: false,
          fuzzy: false,
          filters: { state: pick(stats.states.slice(-15), rng), salary: { gte: 450_000 } },
          limit: 25,
        },
      };
    }
    const c = pick(stats.cities.slice(-40), rng);
    return {
      req: {
        q: pick(stats.rareTerms, rng),
        prefix: false,
        fuzzy: false,
        near: { lat: c.lat, lng: c.lng, radiusKm: 5 },
        filters: { salary: { gte: 350_000 } },
        limit: 25,
      },
    };
  });

  return out;
}

export const DEFAULT_SUITE_COUNTS: Record<QueryClass, number> = {
  keyword_broad: 120,
  keyword_rare: 120,
  prefix_typeahead: 100,
  typo: 100,
  synonym: 80,
  filtered_browse: 140,
  faceted: 120,
  sorted: 140,
  geo_distance: 100,
  cursor_deep: 60,
  zero_hit_tail: 140,
};

/** Generates the frozen 1,220-query visajobs benchmark suite (70% dev / 30% heldout). */
export function buildVisaQuerySuite(docs: readonly JobDoc[], seed = 20261206, seeds?: QuerySeeds): VisaBenchQuery[] {
  return buildQueriesInternal(docs, seed, DEFAULT_SUITE_COUNTS, undefined, seeds);
}

/** Generates fresh unseen adversarial queries from a caller-supplied runtime seed. */
export function generateUnseenQueries(
  docs: readonly JobDoc[],
  seed: number,
  total = 110,
  seeds?: QuerySeeds,
): VisaBenchQuery[] {
  const per = Math.max(5, Math.floor(total / ALL_QUERY_CLASSES.length));
  const counts = Object.fromEntries(ALL_QUERY_CLASSES.map((k) => [k, per])) as Record<QueryClass, number>;
  return buildQueriesInternal(docs, seed, counts, 'unseen', seeds);
}

/**
 * Generates a deterministic Zipf (alpha=0.9) stream of `length` queries from the query suite.
 * Cache hit rates emerge naturally from real traffic skew rather than 5x consecutive repeats.
 */
export function buildZipfStream(
  queries: readonly VisaBenchQuery[],
  length = 2000,
  alpha = 0.9,
  seed = 9001,
): VisaBenchQuery[] {
  // Exclude multi-page cursor descriptors from single-shot stream (use their page-1 req)
  const pool = queries.filter((q) => q.kind !== 'cursor_deep');
  const n = pool.length;
  const rng = makeRng(seed);
  // Permute rank order deterministically so head queries span multiple realistic classes
  const ranked = shuffle(pool, rng);
  const cdf = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += 1 / Math.pow(i + 1, alpha);
    cdf[i] = sum;
  }
  for (let i = 0; i < n; i++) cdf[i] = cdf[i]! / sum;

  const stream: VisaBenchQuery[] = [];
  for (let k = 0; k < length; k++) {
    const u = rng();
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (cdf[mid]! < u) lo = mid + 1;
      else hi = mid;
    }
    stream.push(ranked[lo]!);
  }
  return stream;
}

/** Deterministic SHA256 fingerprint of a query suite. */
export function suiteSha256(queries: readonly VisaBenchQuery[]): string {
  const h = createHash('sha256');
  for (const q of queries) h.update(`${q.id}|${q.kind}|${q.split}|${JSON.stringify(q.req)}|${q.pages ?? 1}\n`);
  return h.digest('hex');
}

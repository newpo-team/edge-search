/**
 * Production visajobs search schema and configuration (mirrored read-only from
 * `visajobs/src/shared/search-schema.ts` and `jobs-index.ts`).
 */
import type { SearchSchema } from '@edge-search/core';

export interface JobDoc {
  [k: string]: unknown;
  id: string;
  slug: string;
  title: string;
  company: string;
  csl: string;
  sponsor: number;
  location: string;
  department: string;
  state: string;
  city: string;
  remote: number; // 0 onsite/unknown | 1 remote (US) | 2 hybrid
  tier: string; // strong | good | some | employer
  nst: number;
  nsoc: number;
  soc: string;
  role: string;
  staffing: number; // 0 | 1
  pay: string; // above2 | above1 | below | ''
  salary: number; // annualised posted minimum (0 = not posted)
  smin: number;
  smax: number;
  unit: string;
  posted: number; // epoch seconds
  lat?: number;
  lng?: number;
}

export const JOBS_INDEX = 'jobs2';
export const SHARD_COUNT = 2;
export const RANK_WINDOW = 500_000;
export const SORT_INDEXES = ['posted', 'nst'] as const;
export const WEB_FACETS = ['tier', 'state', 'role', 'remote'] as const;
export const ALL_FACETS = ['state', 'tier', 'role', 'remote', 'staffing', 'pay'] as const;
export const CARD_FIELDS = [
  'id',
  'slug',
  'title',
  'company',
  'csl',
  'sponsor',
  'location',
  'state',
  'city',
  'remote',
  'tier',
  'nst',
  'soc',
  'role',
  'staffing',
  'pay',
  'salary',
  'smin',
  'smax',
  'unit',
  'posted',
] as const;

export const JOBS_SCHEMA: SearchSchema<JobDoc> = {
  id: 'id',
  fields: {
    title: { weight: 6 },
    company: { weight: 3 },
    location: { weight: 1.5 },
    department: { weight: 1 },
  },
  filterable: ['state', 'city', 'remote', 'tier', 'staffing', 'sponsor', 'role', 'pay', 'soc'],
  facets: ['state', 'tier', 'role', 'remote', 'staffing', 'pay'],
  sortable: ['posted', 'salary', 'nst'],
  geo: { lat: 'lat', lng: 'lng' },
  ranking: {
    recency: { field: 'posted', unit: 's', scale: 21 * 86400, weight: 0.25 },
    numeric: [{ field: 'nst', factor: 0.08, modifier: 'log1p', max: 0.45 }],
    depth: 500,
  },
  text: {
    synonyms: {
      swe: ['software'],
      sde: ['software'],
      ml: ['machine'],
      pm: ['product'],
      sre: ['reliability'],
      qa: ['quality'],
      ds: ['data'],
    },
  },
};

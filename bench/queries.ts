/**
 * The benchmark query suite: typical job-board queries in seven classes. Deterministic.
 */
import type { SearchRequest } from '@edge-search/core';

export interface BenchQuery {
  kind: 'keyword' | 'prefix' | 'filtered' | 'faceted' | 'typo' | 'sorted' | 'browse';
  req: SearchRequest;
}

const keywords = [
  'software engineer', 'registered nurse', 'data scientist', 'financial analyst', 'mechanical engineer',
  'product manager', 'machine learning engineer', 'nurse practitioner icu', 'kubernetes aws', 'senior backend engineer',
  'postdoctoral researcher genomics', 'quantitative analyst', 'physical therapist', 'devops engineer terraform',
  'research scientist nlp',
]; // prettier-ignore
const prefixes = [
  'softw',
  'regis',
  'data sci',
  'mech',
  'pyth',
  'product man',
  'nurse pr',
  'kube',
  'machine lea',
  'analy',
];
const typos = [
  'sofware enginer',
  'registred nurse',
  'kubernets',
  'pharmacsit',
  'mechanicla engineer',
  'data scietist',
  'finacial analyst',
  'phisical therapist',
];

export const suite: BenchQuery[] = [
  // Submitted searches use prefix: false (a UI sends prefix only while the user is typing — the `prefix` class).
  ...keywords.map((q) => ({ kind: 'keyword' as const, req: { q, limit: 20, prefix: false } })),
  ...prefixes.map((q) => ({ kind: 'prefix' as const, req: { q, limit: 10 } })),
  ...keywords.slice(0, 10).map((q, i) => ({
    kind: 'filtered' as const,
    req: {
      q,
      limit: 20,
      prefix: false,
      filters: [
        { state: 'CA' },
        { remote: true },
        { visa_sponsor: true, state: { any: ['NY', 'NJ'] } },
        { salary_max: { gte: 150000 } },
        { employment_type: 'Full-time', seniority: 'Senior' },
      ][i % 5]!,
    },
  })),
  ...keywords.slice(0, 10).map((q) => ({
    kind: 'faceted' as const,
    req: { q, limit: 20, prefix: false, facets: ['state', 'category', 'employment_type'] },
  })),
  ...typos.map((q) => ({ kind: 'typo' as const, req: { q, limit: 20, prefix: false } })),
  ...keywords.slice(0, 8).map((q, i) => ({
    kind: 'sorted' as const,
    req: {
      q,
      limit: 20,
      prefix: false,
      sort: [i % 2 ? { field: 'salary_max', dir: 'desc' as const } : { field: 'posted_day', dir: 'desc' as const }],
    },
  })),
  { kind: 'browse', req: { limit: 20, facets: ['state', 'category', 'employment_type', 'seniority'] } },
  { kind: 'browse', req: { limit: 20, filters: { category: 'Healthcare' }, facets: ['state'] } },
  {
    kind: 'browse',
    req: { limit: 20, filters: { state: 'TX', remote: false }, sort: [{ field: 'posted_day', dir: 'desc' }] },
  },
];

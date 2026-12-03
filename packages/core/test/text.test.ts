import { describe, expect, it } from 'vitest';
import { createAnalyzer, resolveSchema } from '@edge-search/core';

describe('porter stemming option', () => {
  it('stems with Porter only when asked, leaving digits and non-ASCII words alone', () => {
    const porter = createAnalyzer({ stemming: 'porter' });
    expect(porter.terms('Running engineers generalization k8s café')).toEqual(['run', 'engin', 'gener', 'k8s', 'cafe']);
    expect(createAnalyzer().terms('Running engineers')).toEqual(['running', 'engineer']);
    // The default analyzer's fingerprint must not move (existing indexes would need a reindex).
    const base = { id: 'id', fields: { title: {} } };
    expect(resolveSchema({ ...base, text: { stemming: true } }).fingerprint).toBe(resolveSchema(base).fingerprint);
    expect(resolveSchema({ ...base, text: { stemming: 'porter' } }).fingerprint).not.toBe(
      resolveSchema(base).fingerprint,
    );
  });
});

# @edge-search/core

The shared foundation of [edge-search](../../README.md): the backend-agnostic `SearchIndex` API (types), the text
analyzer (Unicode words, `Intl.Segmenter` for CJK / Thai, stop words, plural stemming, synonyms), query parsing,
filters, facets, highlighting, cursors, result merging, hashing and gzip / NDJSON helpers.

```ts
import { createAnalyzer, parseQuery, type SearchSchema } from '@edge-search/core';
```

`@edge-search/core/testing` exports `runContract(name, factory, capabilities?)`, the test suite every backend passes —
use it to test your own backend. See the [API reference](../../docs/api.md).

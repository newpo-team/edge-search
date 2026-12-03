# Third-party notices

edge-search is MIT licensed (see [LICENSE](LICENSE)). It includes code adapted from, or algorithms published by, the
projects below. Each adapted file names its source in its header.

## MiniSearch — MIT

Adapted in `packages/core/src/fuzzy.ts` (`fuzzyTerms`: Levenshtein-matrix walk of a trie with pruning, from
`src/SearchableMap/fuzzySearch.ts`). Source: https://github.com/lucaong/minisearch

```text
Copyright 2022 Luca Ongaro

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## SymSpell — MIT

The symmetric-delete candidate keys (`deleteKeys` in `packages/core/src/fuzzy.ts`, the sqlite backend's typo key
table) implement the SymSpell algorithm by Wolf Garbe, including its prefix-length truncation. No code was copied.
Source: https://github.com/wolfgarbe/SymSpell — Copyright (c) 2018 Wolf Garbe, MIT License (text as above).

## cyrb53 — public domain (or MIT)

`hash53` in `packages/core/src/hash.ts` is bryc's cyrb53 ("cyrb53 (c) 2018 bryc (github.com/bryc). License: Public
domain (or MIT if needed)."). Source: https://github.com/bryc/code/blob/master/jshash/experimental/cyrb53.js

## tinyqueue — ISC

`packages/backend-segments/src/tinyqueue.ts` is ported from [tinyqueue](https://github.com/mourner/tinyqueue) 3.0.0
(TypeScript types and a `replaceTop` method added).

```
ISC License

Copyright (c) 2017, Vladimir Agafonkin

Permission to use, copy, modify, and/or distribute this software for any purpose
with or without fee is hereby granted, provided that the above copyright notice
and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH
REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT,
INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS
OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER
TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF
THIS SOFTWARE.
```

## Design references (no code copied)

- Apache Lucene (Apache-2.0): segment / tombstone / merge model (adjacent merges as in `LogMergePolicy`, tiers as in
  `TieredMergePolicy`), block-tree terms dictionary, impacts (block maxima) for block-max scoring.
- Tantivy (MIT): immutable segments + meta.json generations, skip data with block-wand.
- Ding & Suel, "Faster top-k document retrieval using block-max indexes" (SIGIR 2011); Turtle & Flood MaxScore (1995).
- Pagefind: dictionary fetched on demand from static storage.

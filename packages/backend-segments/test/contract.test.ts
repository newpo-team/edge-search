import { runContract } from '@edge-search/core/testing';
import { memoryStore, SegmentsIndex } from '../src/index.js';

let n = 0;
runContract(
  'segments',
  async (schema, docs) => {
    const ix = new SegmentsIndex({ store: memoryStore(), name: `t${n++}`, schema, pages: { pageSize: 4096 } });
    await ix.upsert(docs);
    return ix;
  },
  { insertionOrder: false },
);

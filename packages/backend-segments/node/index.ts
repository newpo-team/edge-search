/**
 * Node-only parts of `@edge-search/segments`: local directory store, HTTP store client, spill files, offline builds
 * (Format v1 & Format v2), and the `es-segments` CLI.
 *
 * @packageDocumentation
 */
export { fsStore } from './fs-store.js';
export { httpStore, type HttpStoreOptions } from './http-store.js';
export { fileSpill } from './spill.js';
export { buildSegments, buildSegmentsV2, type BuildOptions, type BuildV2Options } from './build.js';
export { main as cli, ndjson, targetStore, targetStoreV2 } from './cli.js';
export { fsStoreV2 } from '../src/v2/store.js';

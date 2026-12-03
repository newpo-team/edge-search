/**
 * Node-only parts of `@edge-search/segments`: local directory store, HTTP store client, spill files, offline builds
 * and the `es-segments` CLI.
 *
 * @packageDocumentation
 */
export { fsStore } from './fs-store.js';
export { httpStore, type HttpStoreOptions } from './http-store.js';
export { fileSpill } from './spill.js';
export { buildSegments, type BuildOptions } from './build.js';
export { main as cli, ndjson, targetStore } from './cli.js';

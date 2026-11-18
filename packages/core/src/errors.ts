/**
 * Errors thrown by every backend. `code` is stable and safe to branch on; the worker maps codes to HTTP statuses.
 *
 * @module
 */
export type SearchErrorCode =
  | 'invalid_schema'
  | 'invalid_request'
  | 'not_filterable'
  | 'not_sortable'
  | 'not_facetable'
  | 'invalid_cursor'
  | 'schema_mismatch'
  | 'too_large'
  | 'backend_error';

export class SearchError extends Error {
  constructor(
    readonly code: SearchErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'SearchError';
  }
}

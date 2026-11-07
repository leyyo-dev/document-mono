import {
  BaseError,
  ConflictError,
  ErrorDef,
  NotFoundError,
  ServiceUnavailableError,
  UnprocessableContentError,
} from '@leyyo/core';

/**
 * `insert` found a document with the key already, or a write broke a unique index: then the
 * index is in its params (`index`).
 */
@ErrorDef({
  message: 'Document {{key}} already exists in {{collection}}',
  fqn: 'leyyo.document.DocumentExistsError',
})
export class DocumentExistsError extends ConflictError {}

/** The document changed since it was read: its CAS does not match. */
@ErrorDef({
  message: 'Document {{key}} in {{collection}} changed since it was read',
  fqn: 'leyyo.document.DocumentChangedError',
})
export class DocumentChangedError extends ConflictError {}

/** `replace`, `patch` or `remove` found no document with the key. */
@ErrorDef({
  message: 'Document {{key}} does not exist in {{collection}}',
  fqn: 'leyyo.document.DocumentMissingError',
})
export class DocumentMissingError extends NotFoundError {}

/** The store could not be reached or did not answer in time; retrying later may help. */
@ErrorDef({
  message: 'Document store {{store}} is unavailable ({{op}})',
  fqn: 'leyyo.document.DocumentUnavailableError',
})
export class DocumentUnavailableError extends ServiceUnavailableError {}

/**
 * A query needs more documents read than the store's scan limit: the store cannot answer it
 * itself, and the base would have to read too many. Narrow the query, or index what it needs.
 */
@ErrorDef({
  message: 'The query reads more than {{limit}} documents of {{collection}} ({{op}})',
  fqn: 'leyyo.document.DocumentScanLimitError',
})
export class DocumentScanLimitError extends UnprocessableContentError {}

/** Any other failure of the store or its library. */
@ErrorDef({
  message: 'Document store {{store}} failed ({{op}})',
  fqn: 'leyyo.document.DocumentStoreError',
})
export class DocumentStoreError extends BaseError {}

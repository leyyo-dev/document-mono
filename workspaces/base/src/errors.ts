import {
  BaseError,
  ConflictError,
  ErrorDef,
  NotFoundError,
  ServiceUnavailableError,
} from '@leyyo/core';

/** `insert` found a document with the key already. */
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

/** Any other failure of the store or its library. */
@ErrorDef({
  message: 'Document store {{store}} failed ({{op}})',
  fqn: 'leyyo.document.DocumentStoreError',
})
export class DocumentStoreError extends BaseError {}

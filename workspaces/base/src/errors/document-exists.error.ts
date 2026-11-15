import { ConflictError, ErrorDef } from '@leyyo/core';

/**
 * `insert` found a document with the key already, or a write broke a unique index: then the
 * index is in its params (`index`).
 */
@ErrorDef({
  message: 'Document {{key}} already exists in {{collection}}',
  fqn: 'leyyo.document.DocumentExistsError',
})
export class DocumentExistsError extends ConflictError {}

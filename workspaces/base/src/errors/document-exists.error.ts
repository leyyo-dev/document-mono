import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * `insert` found a document with the key already, or a write broke a unique index: then the
 * index is in its params (`index`).
 */
@ErrorDef(FQN, {
  message: 'Document {{key}} already exists in {{collection}}',
})
export class DocumentExistsError extends ConflictError {}

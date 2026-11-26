import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** `increment` found a document with the key that is not a counter (`{ value }`); it is left as it is. */
@ErrorDef(FQN, {
  message: 'Document {{key}} in {{collection}} is not a counter',
})
export class DocumentNotCounterError extends ConflictError {}

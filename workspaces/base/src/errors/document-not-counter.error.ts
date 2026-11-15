import { ConflictError, ErrorDef } from '@leyyo/core';

/** `increment` found a document with the key that is not a counter (`{ value }`); it is left as it is. */
@ErrorDef({
  message: 'Document {{key}} in {{collection}} is not a counter',
  fqn: 'leyyo.document.DocumentNotCounterError',
})
export class DocumentNotCounterError extends ConflictError {}

import { ErrorDef, NotFoundError } from '@leyyo/core';

/** `replace`, `patch` or `remove` found no document with the key. */
@ErrorDef({
  message: 'Document {{key}} does not exist in {{collection}}',
  fqn: 'leyyo.document.DocumentMissingError',
})
export class DocumentMissingError extends NotFoundError {}

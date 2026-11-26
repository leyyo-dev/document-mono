import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** `replace`, `patch` or `remove` found no document with the key. */
@ErrorDef(FQN, {
  message: 'Document {{key}} does not exist in {{collection}}',
})
export class DocumentMissingError extends NotFoundError {}

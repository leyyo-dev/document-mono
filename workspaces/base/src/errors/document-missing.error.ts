import { ErrorDef, NotFoundError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/** `replace`, `patch` or `remove` found no document with the key. */
@ErrorDef(FQN, {
  message: 'The {{collection}} document {{key}} does not exist',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentMissingError extends NotFoundError {}

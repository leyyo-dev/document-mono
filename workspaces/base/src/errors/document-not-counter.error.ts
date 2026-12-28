import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/** `increment` found a document with the key that is not a counter (`{ value }`); it is left as it is. */
@ErrorDef(FQN, {
  message: 'The {{collection}} document {{key}} is not a counter',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentNotCounterError extends ConflictError {}

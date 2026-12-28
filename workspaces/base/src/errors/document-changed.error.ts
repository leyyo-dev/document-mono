import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/** The document changed since it was read: its CAS does not match. */
@ErrorDef(FQN, {
  message: 'The {{collection}} document {{key}} changed since it was read',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentChangedError extends ConflictError {}

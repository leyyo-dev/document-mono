import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * Another write or transaction got in the way: the store stopped the call for a conflict that is
 * not a CAS of the caller (a transaction aborted for contention). Retrying may help (409).
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} stopped the call for a conflicting write ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentConflictError extends ConflictError {}

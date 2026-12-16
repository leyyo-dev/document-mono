import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * Another write or transaction got in the way: the store stopped the call for a conflict that is
 * not a CAS of the caller (a transaction aborted for contention). Retrying may help (409).
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} stopped the call for a conflicting write ({{op}})',
})
export class DocumentConflictError extends ConflictError {}

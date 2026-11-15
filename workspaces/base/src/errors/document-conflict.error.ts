import { ConflictError, ErrorDef } from '@leyyo/core';

/**
 * Another write or transaction got in the way: the store stopped the call for a conflict that is
 * not a CAS of the caller (a transaction aborted for contention). Retrying may help (409).
 */
@ErrorDef({
  message: 'Document store {{store}} stopped the call for a conflicting write ({{op}})',
  fqn: 'leyyo.document.DocumentConflictError',
})
export class DocumentConflictError extends ConflictError {}

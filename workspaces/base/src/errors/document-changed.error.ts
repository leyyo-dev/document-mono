import { ConflictError, ErrorDef } from '@leyyo/core';

/** The document changed since it was read: its CAS does not match. */
@ErrorDef({
  message: 'Document {{key}} in {{collection}} changed since it was read',
  fqn: 'leyyo.document.DocumentChangedError',
})
export class DocumentChangedError extends ConflictError {}

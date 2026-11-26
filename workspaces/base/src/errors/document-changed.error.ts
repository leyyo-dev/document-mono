import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** The document changed since it was read: its CAS does not match. */
@ErrorDef(FQN, {
  message: 'Document {{key}} in {{collection}} changed since it was read',
})
export class DocumentChangedError extends ConflictError {}

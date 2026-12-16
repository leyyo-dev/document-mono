import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/** Any other failure of the store or its library. */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} failed ({{op}})',
})
export class DocumentStoreError extends BaseError {}

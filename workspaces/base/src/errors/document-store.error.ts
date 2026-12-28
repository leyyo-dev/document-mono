import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/** Any other failure of the store or its library. */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} failed ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentStoreError extends BaseError {}

import { BaseError, ErrorDef } from '@leyyo/core';

/** Any other failure of the store or its library. */
@ErrorDef({
  message: 'Document store {{store}} failed ({{op}})',
  fqn: 'leyyo.document.DocumentStoreError',
})
export class DocumentStoreError extends BaseError {}

import { ErrorDef, UnprocessableContentError } from '@leyyo/core';

/**
 * A query needs more documents read than the store's scan limit: the store cannot answer it
 * itself, and the base would have to read too many. Narrow the query, or index what it needs.
 */
@ErrorDef({
  message: 'The query reads more than {{limit}} documents of {{collection}} ({{op}})',
  fqn: 'leyyo.document.DocumentScanLimitError',
})
export class DocumentScanLimitError extends UnprocessableContentError {}

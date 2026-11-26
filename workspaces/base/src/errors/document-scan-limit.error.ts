import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A query needs more documents read than the store's scan limit: the store cannot answer it
 * itself, and the base would have to read too many. Narrow the query, or index what it needs.
 */
@ErrorDef(FQN, {
  message: 'The query reads more than {{limit}} documents of {{collection}} ({{op}})',
})
export class DocumentScanLimitError extends UnprocessableContentError {}

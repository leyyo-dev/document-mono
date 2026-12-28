import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A query needs more documents read than the store's scan limit: the store cannot answer it
 * itself, and the base would have to read too many. Narrow the query, or index what it needs.
 */
@ErrorDef(FQN, {
  message: 'The query reads more than {{limit}} {{collection}} documents ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentScanLimitError extends UnprocessableContentError {}

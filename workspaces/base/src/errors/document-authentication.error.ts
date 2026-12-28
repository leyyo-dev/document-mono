import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The store refused the credentials, or they are not valid any more: a problem of the setup
 * (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} refused the credentials ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentAuthenticationError extends BaseError {}

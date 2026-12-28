import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The store could not be reached: the connection was refused or broke, the name did not resolve,
 * the server is down. Retrying later may help. The only class that marks an optional store down
 * (503); a busy store is `DocumentQuotaError`, a slow call `DocumentTimeoutError`.
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} is unavailable ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentUnavailableError extends ServiceUnavailableError {}

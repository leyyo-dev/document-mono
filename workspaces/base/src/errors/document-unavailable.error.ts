import { ErrorDef, ServiceUnavailableError } from '@leyyo/core';

/**
 * The store could not be reached: the connection was refused or broke, the name did not resolve,
 * the server is down. Retrying later may help. The only class that marks an optional store down
 * (503); a busy store is `DocumentQuotaError`, a slow call `DocumentTimeoutError`.
 */
@ErrorDef({
  message: 'Document store {{store}} is unavailable ({{op}})',
  fqn: 'leyyo.document.DocumentUnavailableError',
})
export class DocumentUnavailableError extends ServiceUnavailableError {}

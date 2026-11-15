import { ErrorDef, TooManyRequestsError } from '@leyyo/core';

/**
 * A rate limit, a quota or the throughput of the store stopped the call; retrying later may help
 * (429). The connection stays up.
 */
@ErrorDef({
  message: 'Document store {{store}} refused the call: a limit was reached ({{op}})',
  fqn: 'leyyo.document.DocumentQuotaError',
})
export class DocumentQuotaError extends TooManyRequestsError {}

import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A rate limit, a quota or the throughput of the store stopped the call; retrying later may help
 * (429). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} refused the call: a limit was reached ({{op}})',
})
export class DocumentQuotaError extends TooManyRequestsError {}

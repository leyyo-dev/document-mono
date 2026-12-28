import { ErrorDef, TooManyRequestsError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A rate limit, a quota or the throughput of the store stopped the call; retrying later may help
 * (429). The connection stays up.
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} refused the call: a limit was reached ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentQuotaError extends TooManyRequestsError {}

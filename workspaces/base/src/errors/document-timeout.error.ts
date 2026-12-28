import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * One call ran out of time: the timeout of the library or of the store. Retrying later may help
 * (504); the connection stays up. `isAmbiguous` is `true` when a write may have happened anyway.
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} did not finish the call in time ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentTimeoutError extends GatewayTimeoutError {}

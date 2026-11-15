import { ErrorDef, GatewayTimeoutError } from '@leyyo/core';

/**
 * One call ran out of time: the timeout of the library or of the store. Retrying later may help
 * (504); the connection stays up. `isAmbiguous` is `true` when a write may have happened anyway.
 */
@ErrorDef({
  message: 'Document store {{store}} did not finish the call in time ({{op}})',
  fqn: 'leyyo.document.DocumentTimeoutError',
})
export class DocumentTimeoutError extends GatewayTimeoutError {}

import { BaseError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * The store refused the credentials, or they are not valid any more: a problem of the setup
 * (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef(FQN, {
  message: 'Document store {{connection}} refused the credentials ({{op}})',
})
export class DocumentAuthenticationError extends BaseError {}

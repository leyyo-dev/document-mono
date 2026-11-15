import { BaseError, ErrorDef } from '@leyyo/core';

/**
 * The store refused the credentials, or they are not valid any more: a problem of the setup
 * (500), not of the connection, so it never marks the connection down.
 */
@ErrorDef({
  message: 'Document store {{store}} refused the credentials ({{op}})',
  fqn: 'leyyo.document.DocumentAuthenticationError',
})
export class DocumentAuthenticationError extends BaseError {}

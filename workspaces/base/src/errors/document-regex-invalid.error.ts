import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A `matches` value is a regular expression (`/.../`) the condition allows, and it does not
 * compile; the pattern itself is kept only in the sensitive params.
 */
@ErrorDef(FQN, {
  message: 'The regular expression of {{path}} does not compile',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentRegexInvalidError extends UnprocessableContentError {}

import { ErrorDef, UnprocessableContentError } from '@leyyo/core';

/**
 * A `matches` value is a regular expression (`/.../`) the condition allows, and it does not
 * compile; the pattern itself is kept only in the sensitive params.
 */
@ErrorDef({
  message: 'The regular expression of {{path}} does not compile',
  fqn: 'leyyo.document.DocumentRegexInvalidError',
})
export class DocumentRegexInvalidError extends UnprocessableContentError {}

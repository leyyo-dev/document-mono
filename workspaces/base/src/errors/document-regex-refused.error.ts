import { ErrorDef, UnprocessableContentError } from '@leyyo/core';

/**
 * A `matches` value is a regular expression (`/.../`), and the code did not allow one for the
 * condition (`isRegexAllowed`); the pattern itself is kept only in the sensitive params.
 */
@ErrorDef({
  message: 'The pattern of {{path}} may not be a regular expression',
  fqn: 'leyyo.document.DocumentRegexRefusedError',
})
export class DocumentRegexRefusedError extends UnprocessableContentError {}

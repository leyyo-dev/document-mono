import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A `matches` value is a regular expression (`/.../`), and the code did not allow one for the
 * condition (`isRegexAllowed`); the pattern itself is kept only in the sensitive params.
 */
@ErrorDef(FQN, {
  message: 'The pattern of {{path}} may not be a regular expression',
})
export class DocumentRegexRefusedError extends UnprocessableContentError {}

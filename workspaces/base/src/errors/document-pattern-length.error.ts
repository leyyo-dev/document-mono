import { ErrorDef, UnprocessableContentError } from '@leyyo/core';

/**
 * A `matches` value is longer than `DOCUMENT_PATTERN_MAX_LENGTH` characters (`limit`); the
 * pattern itself is kept only in the sensitive params.
 */
@ErrorDef({
  message: 'The pattern of {{path}} is longer than {{limit}} characters',
  fqn: 'leyyo.document.DocumentPatternLengthError',
})
export class DocumentPatternLengthError extends UnprocessableContentError {}

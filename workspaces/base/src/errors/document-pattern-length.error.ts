import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A `matches` value is longer than `DOCUMENT_PATTERN_MAX_LENGTH` characters (`limit`); the
 * pattern itself is kept only in the sensitive params.
 */
@ErrorDef(FQN, {
  message: 'The pattern of {{path}} is longer than {{limit}} characters',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentPatternLengthError extends UnprocessableContentError {}

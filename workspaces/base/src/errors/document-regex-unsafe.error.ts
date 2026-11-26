import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * A `matches` value is a regular expression (`/.../`) the condition allows, and it repeats a group
 * that repeats or has alternatives (`(a+)+`, `(a|aa)*`), a shape whose backtracking grows
 * exponentially; the pattern itself is kept only in the sensitive params.
 */
@ErrorDef(FQN, {
  message: 'The regular expression of {{path}} may backtrack without end',
})
export class DocumentRegexUnsafeError extends UnprocessableContentError {}

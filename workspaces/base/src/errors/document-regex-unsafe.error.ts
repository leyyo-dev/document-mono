import { ErrorDef, UnprocessableContentError } from '@leyyo/core';

/**
 * A `matches` value is a regular expression (`/.../`) the condition allows, and it repeats a group
 * that repeats or has alternatives (`(a+)+`, `(a|aa)*`), a shape whose backtracking grows
 * exponentially; the pattern itself is kept only in the sensitive params.
 */
@ErrorDef({
  message: 'The regular expression of {{path}} may backtrack without end',
  fqn: 'leyyo.document.DocumentRegexUnsafeError',
})
export class DocumentRegexUnsafeError extends UnprocessableContentError {}

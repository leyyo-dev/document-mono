import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * A `matches` value is a regular expression (`/.../`) the condition allows, and it is outside the
 * linear subset (`linearPattern`): groups, alternatives, two unbounded repeats, an unbounded repeat
 * without `^`, more than 16 ways of `?` and `{n,m}` together, ... Such an expression could keep a
 * backtracking engine busy for minutes. `reason` says what keeps it out, for the caller; the pattern
 * itself is kept only in the sensitive params.
 */
@ErrorDef(FQN, {
  message: 'The regular expression of {{path}} is outside the linear subset: {{reason}}',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentRegexUnsafeError extends UnprocessableContentError {}

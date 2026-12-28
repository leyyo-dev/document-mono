import { ErrorDef, UnprocessableContentError } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * The store stopped a regular expression of a `matches` condition at the match limit of its engine
 * (MongoDB's `match limit exceeded` of PCRE): an expression of the linear subset against a very
 * long text. A client error (422), not a failure of the store: the same query fails again, a
 * shorter text or a narrower expression passes.
 */
@ErrorDef(FQN, {
  message:
    'Document store {{connection}} stopped a regular expression at the match limit of its engine ({{op}})',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentRegexLimitError extends UnprocessableContentError {}

import './leyyo/guard.ts';
import './literals.ts';

export {
  BufferedTransaction,
  type BufferedRead,
  type BufferedReader,
  type BufferedWrite,
} from './buffered.ts';
export {
  DOCUMENT_READ_CONCURRENCY,
  DocumentCollection,
  type DocumentIncrement,
  type DocumentIndex,
  type DocumentPatch,
  type DocumentRecord,
  type DocumentSplit,
  type DocumentValue,
  type DocumentWriteOptions,
} from './collection.ts';
export { DocumentAggregateItems, type DocumentAggregate } from './document-aggregate.ts';
export { DocumentOpItems, type DocumentOp } from './document-op.ts';
export {
  DocumentConnectionScopeItems,
  type DocumentConnectionScope,
} from './document-connection-scope.ts';
export { DocumentAuthenticationError } from './errors/document-authentication.error.ts';
export { DocumentChangedError } from './errors/document-changed.error.ts';
export { DocumentConflictError } from './errors/document-conflict.error.ts';
export { DocumentExistsError } from './errors/document-exists.error.ts';
export { DocumentMissingError } from './errors/document-missing.error.ts';
export { DocumentNotCounterError } from './errors/document-not-counter.error.ts';
export { DocumentPatternLengthError } from './errors/document-pattern-length.error.ts';
export { DocumentQuotaError } from './errors/document-quota.error.ts';
export { DocumentRegexLimitError } from './errors/document-regex-limit.error.ts';
export { DocumentRegexInvalidError } from './errors/document-regex-invalid.error.ts';
export { DocumentRegexRefusedError } from './errors/document-regex-refused.error.ts';
export { DocumentRegexUnsafeError } from './errors/document-regex-unsafe.error.ts';
export { DocumentScanLimitError } from './errors/document-scan-limit.error.ts';
export { DocumentStoreError } from './errors/document-store.error.ts';
export { DocumentTimeoutError } from './errors/document-timeout.error.ts';
export { DocumentUnavailableError } from './errors/document-unavailable.error.ts';
export type { SecretDigest, SourceClosed, SourceOpened } from '@leyyo/core';
export type { DocumentHook } from './hooks.ts';
export { DOCUMENT_CONFIG, DocumentConfig } from './config/document.config.ts';
export { DOCUMENT_CLOSE_TIMEOUT_MS, DocumentHost } from './host.ts';
export { DOCUMENT_MAX_TIMER_MS, documentLimits, type DocumentLimits } from './limits.ts';
export { linearPattern, type LinearPattern } from './linear-pattern.ts';
export { type DocumentMatcher, documentMatcher, type DocumentSelectTree } from './matcher.ts';
export { documentMetrics, type DocumentMetrics, type DocumentResult } from './metrics.ts';
export { type DocumentPatcher, documentPatcher } from './patcher.ts';
export { documents, type DocumentPool } from './pool.ts';
export {
  DOCUMENT_PATTERN_MAX_LENGTH,
  type QueryCheck,
  queryCheck,
  type DocumentAny,
  type DocumentOr,
  type DocumentCondition,
  type DocumentGroup,
  type DocumentGroupOrder,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentGroupValue,
  type DocumentHaving,
  type DocumentOrder,
  type DocumentPattern,
  type DocumentAfter,
  type DocumentQuery,
  type DocumentScalar,
  type DocumentWhere,
} from './query.ts';
export { DocumentSetup, type DocumentFactory, type DocumentSetupLeyyo } from './setup.ts';
export {
  DOCUMENT_DEFAULT_NAME,
  DocumentBase,
  type DocumentBaseLeyyo,
  type DocumentCapabilities,
  type DocumentOpened,
  type DocumentOptions,
  type DocumentSettings,
  type DocumentTransaction,
} from './base.ts';

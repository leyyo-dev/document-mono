import './guard.ts';
import './literals.ts';

export {
  BufferedTransaction,
  type BufferedRead,
  type BufferedReader,
  type BufferedWrite,
} from './buffered.ts';
export {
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
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
  DocumentPatternLengthError,
  DocumentRegexRefusedError,
  DocumentScanLimitError,
  DocumentStoreError,
  DocumentUnavailableError,
} from './errors.ts';
export type { SecretDigest, SourceClosed, SourceOpened } from '@leyyo/core';
export type { DocumentHook } from './hooks.ts';
export { DocumentHost } from './host.ts';
export { DocumentMatcher, documentMatcher, type DocumentSelectTree } from './matcher.ts';
export {
  documentMetrics,
  type DocumentMetrics,
  type DocumentResult,
  type MetricFactory,
} from './metrics.ts';
export { DocumentPatcher, documentPatcher } from './patcher.ts';
export { documents, type DocumentPool } from './pool.ts';
export {
  DOCUMENT_PATTERN_MAX_LENGTH,
  QueryCheck,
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
  type DocumentOptions,
  type DocumentSettings,
  type DocumentTransaction,
} from './base.ts';

// The shared tests of the document packages. They need Vitest, so they live in this test-only
// package (a dev dependency); the fakes that need no Vitest stay in `@leyyo/document/testing`.
import './leyyo/guard.ts';

export {
  documentFailureSuite,
  type DocumentFailureAnswer,
  type DocumentFailureFactory,
  type DocumentFailures,
} from './failures.ts';
export {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
  type DocumentSuiteTarget,
} from './suite.ts';

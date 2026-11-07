// A memory store for tests of code that uses a document store, and the shared tests of document
// drivers (the suite needs Vitest).
export {
  DocumentMemory,
  DocumentMemorySetup,
  MemoryCollection,
  type DocumentMemoryOptions,
} from './memory.ts';
export {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
  type DocumentSuiteTarget,
} from './suite.ts';

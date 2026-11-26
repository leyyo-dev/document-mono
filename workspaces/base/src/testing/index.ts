// A memory store for tests of code that uses a document store; the shared tests of document drivers
// (they need Vitest) are in `@leyyo/document/testing/suite`.
export {
  DocumentMemory,
  DocumentMemorySetup,
  MemoryCollection,
  type DocumentMemoryOptions,
} from './memory.ts';

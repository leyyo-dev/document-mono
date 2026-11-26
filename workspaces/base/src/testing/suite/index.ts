// The shared tests (they need Vitest); `@leyyo/document/testing` loads without it, so a script or
// an example can take its memory drivers and helpers next to those of other packages.
export {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
  type DocumentSuiteTarget,
} from './suite.ts';

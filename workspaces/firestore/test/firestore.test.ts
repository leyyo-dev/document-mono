import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document-testing';
import { DocumentFirestore } from '@leyyo/document-firestore';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against the Firestore emulator when FIRESTORE_EMULATOR_HOST is set (`host:port`), skipped
// otherwise. Each run writes to a collection of its own; the emulator keeps nothing on restart.
const emulatorHost = testTool.envOf('FIRESTORE')['emulatorHost'];

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentFirestore.create(name.replaceAll('_', '-'))
    .configure({ projectId: 'leyyo-test', emulatorHost: emulatorHost ?? '' })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  return {
    collection,
    dispose: async () => {
      await store.native.recursiveDelete(collection.native);
    },
  };
};

describe.skipIf(emulatorHost === undefined)(
  'firestore',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/document-firestore',
      target: 'Firestore emulator (gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators)',
      kind: 'emulator',
    });
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

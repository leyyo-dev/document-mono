import { describe } from 'vitest';
import { documentSuite } from '@leyyo/document/testing';
import { FirestoreStore } from '@leyyo/document-firestore';

// Runs against the Firestore emulator when FIRESTORE_EMULATOR_HOST is set (`host:port`), skipped
// otherwise. Each run writes to a collection of its own; the emulator keeps nothing on restart.
const emulatorHost = process.env['FIRESTORE_EMULATOR_HOST'];

describe.skipIf(emulatorHost === undefined)(
  '[2] firestore',
  () => {
    documentSuite(2, async (name) => {
      const store = FirestoreStore.create(name.replaceAll('_', '-'))
        .firestore({ projectId: 'leyyo-test', emulatorHost: emulatorHost ?? '' })
        .attach();
      await store.connect();
      const collection = store.collection(name);
      return {
        collection,
        dispose: async () => {
          await store.native.recursiveDelete(collection.native);
        },
      };
    });
  },
  120_000,
);

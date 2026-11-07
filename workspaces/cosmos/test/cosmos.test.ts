import { describe } from 'vitest';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { CosmosStore } from '@leyyo/document-cosmos';

// Runs against an account or the emulator when COSMOS_ENDPOINT is set, with COSMOS_KEY and
// COSMOS_DATABASE (`leyyo_test` by default); skipped otherwise. Each run creates a container of
// its own and deletes it at the end. Not run in this repository's checks: the emulator is too
// heavy for the local Docker host, so the SQL is checked as text in sql.test.ts.
const env = process.env;
const endpoint = env['COSMOS_ENDPOINT'];

const create: DocumentSuiteFactory = async (name) => {
  const store = CosmosStore.create(name.replaceAll('_', '-'))
    .cosmos({
      endpoint: endpoint ?? '',
      key: env['COSMOS_KEY'] ?? '',
      database: env['COSMOS_DATABASE'] ?? 'leyyo_test',
    })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: async () => {
      await collection.native.delete();
    },
  };
};

describe.skipIf(endpoint === undefined)(
  '[2] cosmos',
  () => {
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

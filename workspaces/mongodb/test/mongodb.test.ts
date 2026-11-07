import { describe } from 'vitest';
import { documentSuite } from '@leyyo/document/testing';
import { MongoStore } from '@leyyo/document-mongodb';

// Runs against a real server when MONGODB_URL is set (a replica set, for transactions), with
// MONGODB_DATABASE (`leyyo_test` by default); skipped otherwise. Each run writes to a collection
// of its own and drops it at the end.
const env = process.env;
const url = env['MONGODB_URL'];
const database = env['MONGODB_DATABASE'] ?? 'leyyo_test';

describe.skipIf(url === undefined)(
  '[2] mongodb',
  () => {
    documentSuite(2, async (name) => {
      const store = MongoStore.create(name.replaceAll('_', '-'))
        .mongo({ url: url ?? '', database })
        .attach();
      await store.connect();
      // Transactions do not create collections on every version; create it first.
      await store.connected.db.createCollection(name);
      const collection = store.collection(name);
      return {
        collection,
        dispose: async () => {
          await collection.native.drop();
        },
      };
    });
  },
  120_000,
);

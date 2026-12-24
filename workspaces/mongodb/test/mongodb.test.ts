import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document-testing';
import { DocumentMongodb, type MongoCollection } from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when DOCUMENT_MONGODB_URL is set (a replica set, for transactions), with
// DOCUMENT_MONGODB_DATABASE (`leyyo_test` by default); skipped otherwise. Each run writes to a collection
// of its own and drops it at the end.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentMongodb.create(name.replaceAll('_', '-'))
    .configure({ url: url ?? '', database })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: async () => {
      await collection.native.drop();
    },
  };
};

describe.skipIf(url === undefined)(
  'mongodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/document-mongodb',
      target: 'MongoDB 8 (mongo:8)',
      kind: 'container',
    });
    documentSuite(2, create);
    documentUniqueSuite(2, 5, create);

    test('[document-t344] a write conflict and a lost connection inside a transaction run its work again', async () => {
      const { collection, dispose } = await create(`transient_${String(Date.now())}`);
      try {
        const orders = collection as MongoCollection;
        await orders.insert('a', { count: 1 });
        const add = async (atFirst: () => Promise<void>): Promise<number> => {
          let tries = 0;
          await orders.store.transaction(async (tx) => {
            tries++;
            const found = await tx.get(orders, 'a');
            if (tries === 1) {
              await atFirst();
            }
            assert.ok(found !== undefined);
            await tx.replace(orders, found, { count: Number(found.value['count']) + 1 });
          });
          return tries;
        };
        // Another write commits after the read: the server answers the replace with 112.
        assert.equal(await add(() => orders.replace('a', { count: 10 }).then(() => undefined)), 2);
        assert.equal((await orders.get('a'))?.value['count'], 11);
        // The replace loses its connection; the driver marks such an error as transient.
        const tries = await add(() => {
          const lost = new mongodb.MongoNetworkError('connection reset');
          lost.addErrorLabel('TransientTransactionError');
          // `native` is a new object on every read, so the call is replaced on its class.
          vi.spyOn(mongodb.Collection.prototype, 'replaceOne').mockRejectedValueOnce(lost);
          return Promise.resolve();
        });
        assert.equal(tries, 2);
        assert.equal((await orders.get('a'))?.value['count'], 12);
      } finally {
        vi.restoreAllMocks();
        await dispose?.();
      }
    });
  },
  120_000,
);

import { describe, expect, it } from 'vitest';
import type { DeveloperError } from '@leyyo/core';
import { DocumentChangedError } from '@leyyo/document';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { CosmosStore } from '@leyyo/document-cosmos';

// Runs against an account or the emulator when COSMOS_ENDPOINT is set, with COSMOS_KEY and
// COSMOS_DATABASE (`leyyo_test` by default); skipped otherwise. Each run creates a container of
// its own and deletes it at the end. The Linux emulator (vnext-preview) runs it locally:
// COSMOS_ENDPOINT=http://localhost:8081 and its well-known key.
const env = process.env;
const endpoint = env['COSMOS_ENDPOINT'];

const options = (
  container: string,
): Parameters<ReturnType<typeof CosmosStore.create>['cosmos']>[0] => ({
  endpoint: endpoint ?? '',
  key: env['COSMOS_KEY'] ?? '',
  database: env['COSMOS_DATABASE'] ?? 'leyyo_test',
  container,
});

const create: DocumentSuiteFactory = async (name) => {
  const store = CosmosStore.create(name.replaceAll('_', '-')).cosmos(options(name)).attach();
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

    describe('[2.6] partitions', () => {
      // Keys are `{tenant}::{id}`; the tenant is the partition key value.
      const partitioned = async (name: string): Promise<CosmosStore> => {
        const store = CosmosStore.create(name)
          .cosmos(options(name.replaceAll('-', '_')))
          .partitioner((_, key) => key.split('::')[0] ?? key)
          .attach();
        await store.connect();
        await store.collection('records').ensureCollection();
        return store;
      };

      it('[2.6.1] a transaction spans collections of one partition', async () => {
        const store = await partitioned('cosmos-span');
        const records = store.collection('records');
        const outbox = store.collection('outbox');
        try {
          await records.insert('t1::k', { code: 'a' });
          await store.transaction(async (tx) => {
            const read = await tx.get(records, 't1::k');
            if (read !== undefined) {
              await tx.replace(records, read, { code: 'b' });
            }
            await tx.insert(records, 't1::unique::b', { id: 'k' });
            await tx.insert(outbox, 't1::e1', { type: 'changed' });
          });
          expect((await records.get('t1::k'))?.value).toEqual({ code: 'b' });
          expect(await outbox.exists('t1::e1')).toBe(true);
          // Same keys in two collections are two documents.
          await outbox.insert('t1::k', { other: true });
          expect((await records.get('t1::k'))?.value).toEqual({ code: 'b' });
          expect(await records.count()).toBe(2);
        } finally {
          await records.native.delete();
          await store.close();
        }
      });

      it('[2.6.2] refuses documents of two partitions', async () => {
        const store = await partitioned('cosmos-cross');
        const records = store.collection('records');
        try {
          const error = await store
            .transaction(async (tx) => {
              await tx.insert(records, 't1::a', { v: 1 });
              await tx.insert(records, 't2::a', { v: 2 });
            })
            .then(
              () => undefined,
              (e: unknown) => e,
            );
          expect((error as DeveloperError).code).toBe('leyyo.document.cosmos.cross-partition');
          expect(await records.exists('t1::a')).toBe(false);
        } finally {
          await records.native.delete();
          await store.close();
        }
      });

      it('[2.6.3] a document read and changed meanwhile fails the commit', async () => {
        const store = await partitioned('cosmos-read');
        const records = store.collection('records');
        try {
          await records.insert('t1::r', { v: 1 });
          const error = await store
            .transaction(async (tx) => {
              await tx.get(records, 't1::r');
              await records.replace('t1::r', { v: 2 });
              await tx.insert(records, 't1::w', { v: 1 });
            })
            .then(
              () => undefined,
              (e: unknown) => e,
            );
          expect(error).toBeInstanceOf(DocumentChangedError);
          expect(await records.exists('t1::w')).toBe(false);
        } finally {
          await records.native.delete();
          await store.close();
        }
      });
    });
  },
  120_000,
);

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CouchbaseCollection } from '@leyyo/document-couchbase';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { CouchbaseSql } from '../src/sql.ts';

// Runs against a real server when DOCUMENT_COUCHBASE_URL is set (e.g. the local docker Couchbase), with
// DOCUMENT_COUCHBASE_USERNAME, DOCUMENT_COUCHBASE_PASSWORD and DOCUMENT_COUCHBASE_BUCKET; skipped otherwise. Each run creates
// a collection of its own and drops it at the end.
const env = process.env;
const url = env['DOCUMENT_COUCHBASE_URL'];
const bucket = env['DOCUMENT_COUCHBASE_BUCKET'] ?? 'leyyo_test';

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentCouchbase.create(name.replaceAll('_', '-'))
    .configure({
      url: url ?? '',
      bucket,
      scope: '_default',
      username: env['DOCUMENT_COUCHBASE_USERNAME'] ?? '',
      password: env['DOCUMENT_COUCHBASE_PASSWORD'] ?? '',
    })
    .attach();
  await store.connect();
  const { bucket: opened } = store.connected;
  const collection = store.collection(name);
  await collection.ensureCollection();
  // A new collection takes a moment before it accepts writes and queries.
  for (let attempt = 0; ; attempt++) {
    try {
      await collection.native.upsert('probe', {});
      await collection.native.remove('probe');
      break;
    } catch (e) {
      if (attempt > 40) {
        throw e;
      }
      await wait(250);
    }
  }
  await store.native.query(`CREATE PRIMARY INDEX ON ${collection.keyspace}`);
  return {
    collection,
    dispose: async () => {
      await opened.collections().dropCollection(name, '_default');
    },
  };
};

describe.skipIf(url === undefined)(
  '[2] couchbase',
  () => {
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);

    describe('[2.6] list indexes', () => {
      let col: CouchbaseCollection;
      let dispose: (() => Promise<void>) | undefined;
      /** The names of the indexes the plan of the query reads. */
      const indexesOf = async (where: Parameters<CouchbaseSql['where']>[0]): Promise<string[]> => {
        const sql = new CouchbaseSql('d');
        const statement = `EXPLAIN SELECT META(d).id FROM ${col.keyspace} AS d WHERE ${sql.where(where)}`;
        const store = col.store as DocumentCouchbase;
        const result = await store.native.query(statement, { parameters: sql.parameters });
        return [...JSON.stringify(result.rows).matchAll(/"index":"([^"]+)"/g)].map(
          (m) => m[1] ?? '',
        );
      };

      beforeAll(async () => {
        const target = await create(`leyyo_list_${String(Date.now())}`);
        col = target.collection as CouchbaseCollection;
        dispose = target.dispose;
        await col.ensureIndex({ name: 'ix_list_tokens', fields: ['acl.tokens'], isList: true });
      }, 120_000);

      afterAll(async () => {
        await dispose?.();
      }, 120_000);

      it('[2.6.1] intersects and includes are served by the array index', async () => {
        const path = 'acl.tokens';
        expect(await indexesOf([{ path, op: 'intersects', values: ['a', 'b'] }])).toEqual([
          'ix_list_tokens',
        ]);
        expect(await indexesOf([{ path, op: 'includes', values: ['a', 'b'] }])).toEqual([
          'ix_list_tokens',
        ]);
        await col.upsert('a', { acl: { tokens: ['a', 'c'] } });
        await col.upsert('b', { acl: { tokens: ['d'] } });
        const found = await col.find({
          where: [{ path, op: 'intersects', values: ['a', 'b'] }],
          isConsistent: true,
        });
        expect(found.map((r) => r.key)).toEqual(['a']);
      });
    });
  },
  120_000,
);

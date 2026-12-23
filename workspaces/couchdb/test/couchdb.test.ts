import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { DocumentScanLimitError } from '@leyyo/document';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document-testing';
import { DocumentCouchdb, type DocumentCouchdbOptions } from '@leyyo/document-couchdb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a server when DOCUMENT_COUCHDB_URL is set, with DOCUMENT_COUCHDB_USERNAME,
// DOCUMENT_COUCHDB_PASSWORD and DOCUMENT_COUCHDB_DATABASE (`leyyo_test` by default, the prefix of
// the databases); skipped otherwise. Each run creates a database of its own and deletes it at the
// end. Locally: ly-couchdb, DOCUMENT_COUCHDB_URL=http://127.0.0.1:35984, leyyo / Foobar123!!.
const env = testTool.envOf('DOCUMENT_COUCHDB');
const url = env['url'];

const options = (database: string, extra: Partial<DocumentCouchdbOptions> = {}) => ({
  url: url ?? '',
  username: env['username'],
  password: env['password'],
  database: `${env['database'] ?? 'leyyo_test'}_${database}`,
  ...extra,
});

/** A store on a database of its own, made empty; the database is deleted by `drop`. */
const storeOf = async (
  name: string,
  extra: Partial<DocumentCouchdbOptions> = {},
): Promise<{ store: DocumentCouchdb; drop: () => Promise<void> }> => {
  const store = DocumentCouchdb.create(name.replaceAll('_', '-'))
    .configure(options(name, extra))
    .attach();
  await store.connect();
  return {
    store,
    drop: async () => {
      await store.native.db.destroy(store.database).catch(() => undefined);
    },
  };
};

const create: DocumentSuiteFactory = async (name) => {
  const { store, drop } = await storeOf(name);
  const collection = store.collection(name);
  await collection.ensureCollection();
  return { collection, dispose: drop };
};

describe.skipIf(url === undefined)(
  'couchdb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/document-couchdb',
      target: 'CouchDB 3.5 (couchdb:3.5)',
      kind: 'container',
    });
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);

    describe('one database per store', () => {
      test('[document-t250] collections share the database, apart; keys may start with _ and hold any character', async () => {
        const { store, drop } = await storeOf(`ids_${String(Date.now())}`);
        try {
          const orders = store.collection('orders');
          const lines = store.collection('lines');
          await orders.ensureCollection();
          for (const key of ['_design', '_local/x', 'a/b?c#d', 'çğ 🙂', '%2F']) {
            await orders.insert(key, { key });
            testMatch.same((await orders.get(key))?.value, { key });
          }
          await lines.insert('_design', { line: true });
          testMatch.same((await orders.get('_design'))?.value, { key: '_design' });
          assert.equal(await orders.count(), 5);
          assert.equal(await lines.count(), 1);
          testMatch.same(
            (await orders.getMany(['%2F', 'nope', '_local/x'])).map((r) => r?.key),
            ['%2F', undefined, '_local/x'],
          );
          const raw = (await orders.native.get('orders:_design')) as unknown as {
            c: string;
            k: string;
            v: unknown;
          };
          testMatch.like(raw, { c: 'orders', k: '_design', v: { key: '_design' } });
        } finally {
          await drop();
          await store.close();
        }
      });

      test('[document-t251] a sort or a range of strings runs on a scan, in the order of the base, within the scan limit', async () => {
        const { store, drop } = await storeOf(`scan_${String(Date.now())}`, { scanLimit: 3 });
        try {
          const items = store.collection('items');
          await items.ensureCollection();
          // ICU collation would put 'a' before 'B'; the base orders by UTF-16 code unit.
          for (const [key, s] of [
            ['1', 'a'],
            ['2', 'B'],
            ['3', 'c'],
          ]) {
            await items.insert(key ?? '', { s, n: Number(key) });
          }
          testMatch.same(
            (await items.find({ orderBy: [{ path: 's', direction: 'asc' }] })).map((r) => r.key),
            ['2', '1', '3'],
          );
          testMatch.same(
            (await items.find({ where: [{ path: 's', op: 'gt', values: ['B'] }] }))
              .map((r) => r.key)
              .sort(),
            ['1', '3'],
          );
          await items.insert('4', { s: 'd', n: 4 });
          await assert.rejects(
            items.find({ orderBy: [{ path: 'n', direction: 'desc' }] }),
            DocumentScanLimitError,
          );
          // A native condition narrows the scan to what it reads.
          testMatch.same(
            (
              await items.find({
                where: [{ path: 'n', op: 'gte', values: [3] }],
                orderBy: [{ path: 'n', direction: 'desc' }],
              })
            ).map((r) => r.key),
            ['4', '3'],
          );
        } finally {
          await drop();
          await store.close();
        }
      });

      test('[document-t252] concurrent upserts and counter steps all land', async () => {
        const { store, drop } = await storeOf(`race_${String(Date.now())}`);
        try {
          const items = store.collection('items');
          await items.ensureCollection();
          await Promise.all(Array.from({ length: 8 }, (_, i) => items.upsert('u', { i })));
          assert.equal(await items.exists('u'), true);
          const steps = await Promise.all(Array.from({ length: 8 }, () => items.increment('c')));
          testMatch.same(
            [...steps].sort((a, b) => a - b),
            [1, 2, 3, 4, 5, 6, 7, 8],
          );
        } finally {
          await drop();
          await store.close();
        }
      });
    });
  },
  120_000,
);

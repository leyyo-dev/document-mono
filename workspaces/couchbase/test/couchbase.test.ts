import { afterAll, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { developerWarnings } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import type { CouchbaseCollection } from '@leyyo/document-couchbase';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document-testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import type { Cluster } from 'couchbase';
import { vitestKit } from '@leyyo/test/vitest';
import { CouchbaseSql } from '../src/sql.ts';

// Runs against a real server when DOCUMENT_COUCHBASE_URL is set (e.g. ly-couchbase:
// couchbase://127.0.0.1:41210?network=external), with DOCUMENT_COUCHBASE_USERNAME,
// DOCUMENT_COUCHBASE_PASSWORD and DOCUMENT_COUCHBASE_BUCKET; skipped otherwise. Each run creates
// a collection of its own and drops it at the end.
const env = testTool.envOf('DOCUMENT_COUCHBASE');
const url = env['url'];
const bucket = env['bucket'] ?? 'leyyo_test';

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentCouchbase.create(name.replaceAll('_', '-'))
    .configure({
      url: url ?? '',
      bucket,
      scope: '_default',
      username: env['username'] ?? '',
      password: env['password'] ?? '',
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
      await testTool.settle(250);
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
  'couchbase',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/document-couchbase',
      target: 'Couchbase Server 8.0.3 (couchbase/server:8.0.3)',
      kind: 'container',
    });
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);

    describe('list indexes', () => {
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

      test('[document-t127] intersects and includes are served by the array index', async () => {
        const path = 'acl.tokens';
        testMatch.same(await indexesOf([{ path, op: 'intersects', values: ['a', 'b'] }]), [
          'ix_list_tokens',
        ]);
        testMatch.same(await indexesOf([{ path, op: 'includes', values: ['a', 'b'] }]), [
          'ix_list_tokens',
        ]);
        await col.upsert('a', { acl: { tokens: ['a', 'c'] } });
        await col.upsert('b', { acl: { tokens: ['d'] } });
        const found = await col.find({
          where: [{ path, op: 'intersects', values: ['a', 'b'] }],
          isConsistent: true,
        });
        testMatch.same(
          found.map((r) => r.key),
          ['a'],
        );
      });
    });

    describe('indexes that end with the key', () => {
      let col: CouchbaseCollection;
      let dispose: (() => Promise<void>) | undefined;
      const native = (): Cluster => (col.store as DocumentCouchbase).native;
      const keysOf = async (name: string): Promise<string[] | undefined> => {
        const { rows } = await native().query<string[]>(
          'SELECT RAW index_key FROM system:indexes WHERE keyspace_id = $1 AND name = $2',
          { parameters: [col.name, name] },
        );
        return rows[0];
      };

      beforeAll(async () => {
        const target = await create(`leyyo_key_${String(Date.now())}`);
        col = target.collection as CouchbaseCollection;
        dispose = target.dispose;
      }, 120_000);

      afterAll(async () => {
        await dispose?.();
      }, 120_000);

      test('[document-t339] ensureIndex ends an index with META().id, and keeps an older one of the name without it, with one warning', async () => {
        await native().query(`CREATE INDEX ix_old ON ${col.keyspace}(t, o.g)`);
        await native().query(`CREATE INDEX ix_other ON ${col.keyspace}(z)`);
        const warn = vi.spyOn(developerWarnings, 'warn');
        try {
          await col.ensureIndex({ name: 'ix_new', fields: ['t', 'g'] });
          await col.ensureIndex({ name: 'ix_new', fields: ['t', 'g'] });
          assert.deepEqual(await keysOf('ix_new'), ['`t`', '`g`', '(meta().`id`)']);
          // Another index of the name is kept without a word, as `IF NOT EXISTS` always did.
          await col.ensureIndex({ name: 'ix_other', fields: ['t'] });
          assert.equal(warn.mock.calls.length, 0);
          await col.ensureIndex({ name: 'ix_old', fields: ['t', 'o.g'] });
          assert.deepEqual(await keysOf('ix_old'), ['`t`', '(`o`.`g`)']);
          assert.equal(warn.mock.calls.length, 1);
          const [key, message, params] = warn.mock.calls[0] ?? [];
          assert.equal(key, 'leyyo.document.keyless.index');
          assert.match(String(message), /"ix_old"/);
          assert.equal(params?.['key'], 'META().id');
        } finally {
          warn.mockRestore();
          developerWarnings.$testReset();
        }
        // The ascending page is read from the index, in its order, without an Order operator.
        const sql = `EXPLAIN SELECT META(d).id FROM ${col.keyspace} AS d WHERE d.t = "a" ORDER BY d.g ASC, META(d).id ASC LIMIT 20 OFFSET 40`;
        const plan = JSON.stringify((await native().query(sql)).rows);
        assert.match(plan, /"index":"ix_new"/);
        assert.doesNotMatch(plan, /"#operator":"Order"/);
      });

      test('[document-t351] a descending page, by offset and by place, is read from an index with isDescending in its order, without an Order operator', async () => {
        await col.ensureIndex({ name: 'ix_down', fields: ['t', 'g'], isDescending: true });
        await col.ensureIndex({ name: 'ix_down', fields: ['t', 'g'], isDescending: true });
        assert.equal((await keysOf('ix_down'))?.filter((k) => k.endsWith(' DESC')).length, 3);
        const from = `EXPLAIN SELECT META(d).id FROM ${col.keyspace} AS d WHERE d.t = "a"`;
        const order = 'ORDER BY d.g DESC, META(d).id DESC LIMIT 20';
        for (const sql of [
          `${from} ${order} OFFSET 40`,
          `${from} AND ((d.g < 7 OR d.g IS NOT VALUED) OR (d.g = 7 AND META(d).id < "k")) ${order}`,
        ]) {
          const plan = JSON.stringify((await native().query(sql)).rows);
          assert.match(plan, /"index":"ix_down"/);
          assert.doesNotMatch(plan, /"#operator":"Order"/);
        }
        await Promise.all(
          ['a', 'b', 'c', 'd'].map((k, i) => col.upsert(k, { t: 'a', g: i === 3 ? 2 : i })),
        );
        const rows = await col.find({
          where: [{ path: 't', op: 'eq', values: ['a'] }],
          orderBy: [{ path: 'g', direction: 'desc' }],
          isConsistent: true,
        });
        testMatch.same(
          rows.map((r) => r.key),
          ['d', 'c', 'b', 'a'],
        );
      });
    });
  },
  120_000,
);

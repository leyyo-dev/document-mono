import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentFirestore, type FirestoreCollection } from '@leyyo/document-firestore';
import { vitestKit } from '@leyyo/test/vitest';

// What only the Firestore store does; against the emulator of FIRESTORE_EMULATOR_HOST.
const emulatorHost = testTool.envOf('FIRESTORE')['emulatorHost'];

describe.skipIf(emulatorHost === undefined)('keys and native queries', () => {
  vitestKit.useRealRun({
    package: '@leyyo/document-firestore',
    target: 'Firestore emulator (gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators)',
    kind: 'emulator',
  });
  let col: FirestoreCollection;

  beforeAll(async () => {
    const store = DocumentFirestore.create('keys')
      .configure({ projectId: 'leyyo-test', emulatorHost: emulatorHost ?? '', scanLimit: 5 })
      .attach();
    await store.connect();
    col = store.collection(`keys_${String(process.pid)}_${String(Date.now())}`);
  });

  afterAll(async () => {
    if (col.store.isConnected) {
      await (col.store as DocumentFirestore).native.recursiveDelete(col.native);
      await col.store.close();
    }
    documents.$testReset();
  });

  test('[document-t160] keys Firestore forbids are escaped and come back as they were', async () => {
    const keys = ['a/b', '.', '..', '__x__', '100%', 'ç/ğ'];
    for (const [i, key] of keys.entries()) {
      await col.insert(key, { i, t: 'k' });
    }
    testMatch.same(
      (await col.getMany(keys)).map((r) => r?.key),
      keys,
    );
    const found = await col.find({ where: [{ path: 't', op: 'eq', values: ['k'] }] });
    testMatch.same(found.map((r) => r.key).sort(), [...keys].sort());
    await col.remove('a/b');
    assert.equal(await col.exists('a/b'), false);
  });

  test('[document-t161] native conditions sort and count in Firestore, past the scan limit', async () => {
    for (const n of [1, 2, 3, 4, 5, 6, 7]) {
      await col.upsert(`n${String(n)}`, { t: 'n', n });
    }
    const where = [{ path: 't', op: 'eq', values: ['n'] }] as const;
    const found = await col.find({
      where: [...where, { path: 'n', op: 'gte', values: [2] }],
      orderBy: [{ path: 'n', direction: 'desc' }],
      limit: 2,
      offset: 1,
    });
    testMatch.same(
      found.map((r) => r.key),
      ['n6', 'n5'],
    );
    assert.equal(await col.count([...where]), 7);
    const groups = await col.aggregate({
      where,
      groupBy: [],
      values: [
        { as: 'lines', fn: 'count' },
        { as: 'mean', fn: 'avg', path: 'n' },
      ],
    });
    testMatch.same(groups, { groups: [{ keys: [], values: { lines: 7, mean: 4 } }], total: 1 });
  });

  test('[document-t162] a query left to the base reads at most the scan limit', async () => {
    // `ends` is not native: the base scans the seven documents of t = n, two over the limit.
    await assert.rejects(
      col.find({
        where: [
          { path: 't', op: 'eq', values: ['n'] },
          { path: 't', op: 'ends', values: ['n'] },
        ],
      }),
      { message: /reads more than 5/ },
    );
  });

  test('[document-t248] patches of one document at once each write under the update time they read, so none is lost', async () => {
    await col.insert('p', { t: 'p' });
    await Promise.all([
      col.patch('p', { set: { a: 1 } }),
      col.patch('p', { set: { b: 2 } }),
      col.patch('p', { set: { c: 3 } }),
    ]);
    testMatch.same((await col.get('p'))?.value, { t: 'p', a: 1, b: 2, c: 3 });
  });
});

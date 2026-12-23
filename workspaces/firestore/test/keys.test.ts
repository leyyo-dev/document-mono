import { afterAll, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentFirestore, type FirestoreCollection } from '@leyyo/document-firestore';
import type { FieldPath, Query } from '@google-cloud/firestore';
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

  test('[document-t321] a native order ends with the document id in the direction of its last field, in the query itself', async () => {
    for (const [key, r, s] of [
      ['o3', 1, 1],
      ['o1', 1, 2],
      ['o4', 1, 2],
      ['o2', 1, 1],
    ] as const) {
      await col.upsert(key, { t: 'o', r, s });
    }
    const where = [
      { path: 't', op: 'eq', values: ['o'] },
      { path: 'r', op: 'gte', values: [1] },
      { path: 's', op: 'gte', values: [1] },
    ] as const;
    // What the driver asks, read from the calls of the SDK's query: the emulator, a Standard
    // edition, appends the id by itself, so the result alone would not tell.
    const query = Object.getPrototypeOf(Object.getPrototypeOf(col.native)) as Query;
    const spy = vi.spyOn(query, 'orderBy');
    const paged = async (
      orderBy: readonly { path: string; direction: 'asc' | 'desc' }[],
    ): Promise<string[]> => {
      const keys: string[] = [];
      for (let offset = 0; offset < 4; offset++) {
        keys.push(
          ...(await col.find({ where: [...where], orderBy, limit: 1, offset })).map((r) => r.key),
        );
      }
      return keys;
    };
    testMatch.same(await paged([{ path: 'r', direction: 'desc' }]), ['o4', 'o1', 'o3', 'o2']);
    testMatch.same(
      spy.mock.calls
        .slice(0, 3)
        .map(([field, direction]) => [
          typeof field === 'string'
            ? field
            : (field as FieldPath & { formattedName: string }).formattedName,
          direction,
        ]),
      [
        ['r', 'desc'],
        // An inequality filter the order does not name: Firestore sorts by its field next.
        ['s', 'desc'],
        ['__name__', 'desc'],
      ],
    );
    testMatch.same(await paged([{ path: 'r', direction: 'asc' }]), ['o2', 'o3', 'o1', 'o4']);
    testMatch.same(
      await paged([
        { path: 's', direction: 'desc' },
        { path: 'r', direction: 'asc' },
      ]),
      ['o1', 'o4', 'o2', 'o3'],
    );
    // Without an order the query stays as it was.
    spy.mockClear();
    testMatch.same((await col.find({ where: [...where], limit: 4 })).length, 4);
    assert.equal(spy.mock.calls.length, 0);
    spy.mockRestore();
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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentFirestore, type FirestoreCollection } from '@leyyo/document-firestore';

// What only the Firestore store does; against the emulator of FIRESTORE_EMULATOR_HOST.
const emulatorHost = testTool.envOf('FIRESTORE')['emulatorHost'];

describe.skipIf(emulatorHost === undefined)('[4.1] keys and native queries', () => {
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

  it('[4.1.1] keys Firestore forbids are escaped and come back as they were', async () => {
    const keys = ['a/b', '.', '..', '__x__', '100%', 'ç/ğ'];
    for (const [i, key] of keys.entries()) {
      await col.insert(key, { i, t: 'k' });
    }
    expect((await col.getMany(keys)).map((r) => r?.key)).toEqual(keys);
    const found = await col.find({ where: [{ path: 't', op: 'eq', values: ['k'] }] });
    expect(found.map((r) => r.key).sort()).toEqual([...keys].sort());
    await col.remove('a/b');
    expect(await col.exists('a/b')).toBe(false);
  });

  it('[4.1.2] native conditions sort and count in Firestore, past the scan limit', async () => {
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
    expect(found.map((r) => r.key)).toEqual(['n6', 'n5']);
    expect(await col.count([...where])).toBe(7);
    const groups = await col.aggregate({
      where,
      groupBy: [],
      values: [
        { as: 'lines', fn: 'count' },
        { as: 'mean', fn: 'avg', path: 'n' },
      ],
    });
    expect(groups).toEqual({ groups: [{ keys: [], values: { lines: 7, mean: 4 } }], total: 1 });
  });

  it('[4.1.3] a query left to the base reads at most the scan limit', async () => {
    // `ends` is not native: the base scans the seven documents of t = n, two over the limit.
    await expect(
      col.find({
        where: [
          { path: 't', op: 'eq', values: ['n'] },
          { path: 't', op: 'ends', values: ['n'] },
        ],
      }),
    ).rejects.toThrow('reads more than 5');
  });
});

import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { BaseError, DeveloperError } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentPatternLengthError,
  DocumentRegexRefusedError,
  DocumentRegexUnsafeError,
  DocumentUnavailableError,
  documentMatcher,
  type DocumentAfter,
  type DocumentCollection,
  type DocumentOrder,
  type DocumentWhere,
} from '@leyyo/document';

/** An empty, queryable collection for the suite, with how to remove it afterwards. */
export interface DocumentSuiteTarget {
  readonly collection: DocumentCollection;
  readonly dispose?: () => Promise<void>;
}

/** Opens the store and gives an empty collection whose name is unique per call. */
export type DocumentSuiteFactory = (name: string) => Promise<DocumentSuiteTarget>;

/**
 * The behaviour every document driver must have:
 * `documentSuite(2, async (name) => ({ collection: ..., dispose: ... }))`. The collection must
 * answer queries (a primary index where the store needs one); the suite closes the store at the
 * end, after `dispose`.
 */
export function documentSuite(_file: number, create: DocumentSuiteFactory): void {
  let target: DocumentSuiteTarget | undefined;
  let col: DocumentCollection;

  const keys = async (...where: DocumentWhere[]): Promise<string[]> =>
    (await col.find({ where, isConsistent: true })).map((r) => r.key).sort();

  // The keys of a query read page by page with `after`, each page from the place of the last
  // document of the one before; `between` runs after every page with its keys.
  const pagedAfter = async (
    where: readonly DocumentWhere[],
    orderBy: readonly DocumentOrder[],
    limit: number,
    between?: (page: readonly string[], round: number) => Promise<void>,
  ): Promise<string[]> => {
    const found: string[] = [];
    let after: DocumentAfter | undefined;
    for (let round = 0; round < 100; round++) {
      const page = await col.find({
        where,
        orderBy,
        limit,
        ...(after === undefined ? {} : { after }),
        isConsistent: true,
      });
      const last = page.at(-1);
      if (last === undefined) {
        return found;
      }
      assert.ok(page.length <= limit);
      found.push(...page.map((r) => r.key));
      after = documentMatcher.position(last, orderBy);
      await between?.(
        page.map((r) => r.key),
        round,
      );
    }
    return found;
  };

  beforeAll(async () => {
    target = await create(`suite_${String(process.pid)}_${String(Date.now())}`);
    col = target.collection;
  });

  afterAll(async () => {
    if (target === undefined) {
      return;
    }
    await target.dispose?.();
    await col.store.close();
  });

  describe(`keys and values`, () => {
    test(`[document-t21] inserts, reads and checks a document`, async () => {
      const cas = await col.insert('k1', { a: 1, nested: { b: 'x' } });
      assert.equal(typeof cas, 'string');
      const found = await col.get('k1');
      testMatch.same(found?.value, { a: 1, nested: { b: 'x' } });
      assert.equal(found?.cas, cas);
      assert.equal(await col.exists('k1'), true);
      assert.equal(await col.get('nope'), undefined);
      assert.equal(await col.exists('nope'), false);
    });

    test(`[document-t22] refuses a second insert of a key`, async () => {
      await assert.rejects(col.insert('k1', { a: 2 }), DocumentExistsError);
    });

    test(`[document-t23] reads many documents in their order`, async () => {
      await col.insert('k2', { a: 2 });
      const found = await col.getMany(['k2', 'nope', 'k1']);
      testMatch.same(
        found.map((r) => r?.key),
        ['k2', undefined, 'k1'],
      );
    });

    test(`[document-t24] replaces with the current CAS and refuses a stale one`, async () => {
      const read = await col.get('k2');
      const cas = await col.replace('k2', { a: 3 }, { cas: read?.cas ?? '' });
      testMatch.same((await col.get('k2'))?.value, { a: 3 });
      await assert.rejects(
        col.replace('k2', { a: 4 }, { cas: read?.cas ?? '' }),
        DocumentChangedError,
      );
      await col.replace('k2', { a: 5 }, { cas: cas ?? '' });
      await assert.rejects(col.replace('nope', { a: 1 }), DocumentMissingError);
    });

    test(`[document-t25] upserts a new and an existing document`, async () => {
      await col.upsert('k3', { a: 1 });
      await col.upsert('k3', { a: 2 });
      testMatch.same((await col.get('k3'))?.value, { a: 2 });
    });

    test(`[document-t26] patches fields; removing a missing one is fine`, async () => {
      await col.patch('k1', { set: { 'nested.c': true, d: [1] }, unset: ['a', 'gone', 'x.y'] });
      testMatch.same((await col.get('k1'))?.value, { nested: { b: 'x', c: true }, d: [1] });
      await assert.rejects(col.patch('nope', { set: { a: 1 } }), DocumentMissingError);
      await assert.rejects(col.patch('k1', { set: { a: 1 } }, { cas: '1' }), DocumentChangedError);
    });

    test(`[document-t27] removes a document; a missing one is refused`, async () => {
      await col.remove('k3');
      assert.equal(await col.exists('k3'), false);
      await assert.rejects(col.remove('k3'), DocumentMissingError);
    });

    test(`[document-t28] counts up a counter from its start`, async () => {
      assert.equal(await col.increment('ctr', { initial: 100 }), 100);
      assert.equal(await col.increment('ctr'), 101);
      assert.equal(await col.increment('ctr', { delta: 5 }), 106);
    });

    test(`[document-t29] ensureCollection leaves an existing collection as it is`, async () => {
      await col.ensureCollection();
      await col.ensureCollection();
      assert.equal(await col.exists('k1'), true);
    });

    test(`[document-t30] find gives the CAS of each document, so a stale replace is refused`, async () => {
      await col.upsert('cas:1', { t: 'cas', a: 1 });
      const [found] = await col.find({
        where: [{ path: 't', op: 'eq', values: ['cas'] }],
        isConsistent: true,
      });
      testMatch.same(found?.cas, (await col.get('cas:1'))?.cas);
      await col.replace('cas:1', { t: 'cas', a: 2 }, { cas: found?.cas ?? '' });
      await assert.rejects(
        col.replace('cas:1', { t: 'cas', a: 3 }, { cas: found?.cas ?? '' }),
        DocumentChangedError,
      );
      testMatch.same((await col.get('cas:1'))?.value, { t: 'cas', a: 2 });
    });

    test(`[document-t31] refuses null as a document, as it refuses other values that are no object`, async () => {
      // Callers without types (JSON from a request) can pass null; it has no fields.
      const empty = null as never;
      await assert.rejects(col.insert('null:1', empty), DeveloperError);
      await assert.rejects(col.upsert('null:1', empty), DeveloperError);
      await col.insert('null:2', { a: 1 });
      await assert.rejects(col.replace('null:2', empty), DeveloperError);
      assert.equal(await col.exists('null:1'), false);
      testMatch.same((await col.get('null:2'))?.value, { a: 1 });
    });
  });

  describe(`queries`, () => {
    beforeAll(async () => {
      await col.upsert('q:a', {
        t: 'q',
        n: 1,
        s: 'apple',
        b: true,
        tags: ['x', 'y'],
        o: { k: 1 },
        z: null,
      });
      await col.upsert('q:b', { t: 'q', n: 2, s: 'banana', b: false, tags: [], o: {} });
      await col.upsert('q:c', { t: 'q', n: 3, s: 'cherry', tags: ['y'] });
      await col.upsert('q:d', { t: 'q', n: '4', s: 'a*b?c' });
    });

    const q = { path: 't', op: 'eq', values: ['q'] } as const;

    test(`[document-t32] null, undefined and booleans`, async () => {
      testMatch.same(await keys(q, { path: 'z', op: 'null' }), ['q:a']);
      testMatch.same(await keys(q, { path: 'b', op: 'not-null' }), ['q:a', 'q:b']);
      testMatch.same(await keys(q, { path: 'b', op: 'undefined' }), ['q:c', 'q:d']);
      testMatch.same(await keys(q, { path: 'z', op: 'not-undefined' }), ['q:a']);
      testMatch.same(await keys(q, { path: 'b', op: 'true' }), ['q:a']);
      testMatch.same(await keys(q, { path: 'b', op: 'false' }), ['q:b']);
    });

    test(`[document-t33] equality skips missing fields, also for not-eq`, async () => {
      testMatch.same(await keys(q, { path: 'n', op: 'eq', values: [2] }), ['q:b']);
      testMatch.same(await keys(q, { path: 'b', op: 'not-eq', values: [true] }), ['q:b']);
      testMatch.same(await keys(q, { path: 'n', op: 'not-eq', values: [2] }), [
        'q:a',
        'q:c',
        'q:d',
      ]);
    });

    test(`[document-t34] comparisons match only the value's type`, async () => {
      testMatch.same(await keys(q, { path: 'n', op: 'gt', values: [1] }), ['q:b', 'q:c']);
      testMatch.same(await keys(q, { path: 'n', op: 'gte', values: [2] }), ['q:b', 'q:c']);
      testMatch.same(await keys(q, { path: 'n', op: 'lt', values: [2] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'n', op: 'lte', values: [2] }), ['q:a', 'q:b']);
      testMatch.same(await keys(q, { path: 'n', op: 'between', values: [2, 3] }), ['q:b', 'q:c']);
      testMatch.same(await keys(q, { path: 'n', op: 'not-between', values: [2, 3] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'n', op: 'gte', values: ['0'] }), ['q:d']);
    });

    test(`[document-t35] string operators`, async () => {
      testMatch.same(await keys(q, { path: 's', op: 'starts', values: ['b'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 's', op: 'not-starts', values: ['b'] }), [
        'q:a',
        'q:c',
        'q:d',
      ]);
      testMatch.same(await keys(q, { path: 's', op: 'ends', values: ['rry'] }), ['q:c']);
      testMatch.same(await keys(q, { path: 's', op: 'not-ends', values: ['e'] }), [
        'q:b',
        'q:c',
        'q:d',
      ]);
      testMatch.same(await keys(q, { path: 's', op: 'contains', values: ['an'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 's', op: 'not-contains', values: ['a'] }), ['q:c']);
      testMatch.same(await keys(q, { path: 's', op: 'starts', values: ['a*'] }), ['q:d']);
      testMatch.same(await keys(q, { path: 's', op: 'starts', values: ['a_'] }), []);
    });

    test(`[document-t36] patterns: wildcards over the whole string, or a regular expression`, async () => {
      testMatch.same(await keys(q, { path: 's', op: 'matches', values: ['b*a'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 's', op: 'matches', values: ['?pple'] }), ['q:a']);
      testMatch.same(
        await keys(q, { path: 's', op: 'matches', values: ['/err/'], isRegexAllowed: true }),
        ['q:c'],
      );
      testMatch.same(await keys(q, { path: 's', op: 'not-matches', values: ['*a*'] }), ['q:c']);
    });

    test(`[document-t37] lists of values`, async () => {
      testMatch.same(await keys(q, { path: 's', op: 'in', values: ['apple', 'cherry'] }), [
        'q:a',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 's', op: 'not-in', values: ['apple', 'cherry'] }), [
        'q:b',
        'q:d',
      ]);
    });

    test(`[document-t38] arrays and objects`, async () => {
      testMatch.same(await keys(q, { path: 'tags', op: 'empty-array' }), ['q:b']);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-empty-array' }), ['q:a', 'q:c']);
      testMatch.same(await keys(q, { path: 'tags', op: 'includes', values: ['x', 'y'] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-includes', values: ['x', 'y'] }), [
        'q:b',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'intersects', values: ['y', 'w'] }), [
        'q:a',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-intersects', values: ['x'] }), [
        'q:b',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'o', op: 'exists', values: ['k'] }), ['q:a']);
      testMatch.same(await keys(q, { path: 'o', op: 'not-exists', values: ['k'] }), ['q:b']);
      testMatch.same(await keys(q, { path: 'o.k', op: 'eq', values: [1] }), ['q:a']);
    });

    test(`[document-t39] orders, pages and counts`, async () => {
      const found = await col.find({
        where: [q, { path: 'n', op: 'gte', values: [1] }],
        orderBy: [{ path: 'n', direction: 'desc' }],
        limit: 2,
        offset: 1,
        isConsistent: true,
      });
      testMatch.same(
        found.map((r) => r.key),
        ['q:b', 'q:a'],
      );
      assert.equal(await col.count([q], { isConsistent: true }), 4);
      assert.equal(
        await col.count([q, { path: 'b', op: 'not-undefined' }], { isConsistent: true }),
        2,
      );
    });

    test(`[document-t40] creates an index once`, async () => {
      const index = {
        name: `ix_${col.name}_t_n`,
        fields: ['t', 'n'],
        where: [{ path: 'b', op: 'undefined' as const }],
      };
      await assert.doesNotReject(col.ensureIndex(index));
      await assert.doesNotReject(col.ensureIndex(index));
    });

    test(`[document-t205] two pods that create the same indexes at once both succeed`, async () => {
      // Each pod creates its indexes one after the other, as a store does at start; the two pods
      // race for every one of them (Couchbase refuses a build while another runs on the keyspace).
      const indexes = ['p', 'q', 'r'].map((f) => ({
        name: `ix_${col.name}_race_${f}`,
        fields: [f],
      }));
      const pod = async (): Promise<void> => {
        for (const index of indexes) {
          await col.ensureIndex(index);
        }
      };
      await assert.doesNotReject(Promise.all([pod(), pod()]));
    });

    test(`[document-t41] any: one element of a list matches every condition, also nested`, async () => {
      await col.upsert('l:a', {
        t: 'l',
        lines: [
          { sku: 'a', qty: 1 },
          { sku: 'b', qty: 5, parts: [{ id: 'p1', ok: true }] },
        ],
      });
      await col.upsert('l:b', { t: 'l', lines: [{ sku: 'a', qty: 3 }, 'loose'] });
      await col.upsert('l:c', { t: 'l', lines: { sku: 'a', qty: 3 } });
      const l = { path: 't', op: 'eq', values: ['l'] } as const;
      const line = (...where: DocumentWhere[]): DocumentWhere => ({ any: 'lines', where });
      testMatch.same(await keys(l, line({ path: 'sku', op: 'eq', values: ['a'] })), ['l:a', 'l:b']);
      // The same element, not one of each.
      testMatch.same(
        await keys(
          l,
          line({ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt', values: [1] }),
        ),
        ['l:b'],
      );
      testMatch.same(
        await keys(
          l,
          line(
            { path: 'sku', op: 'eq', values: ['b'] },
            { any: 'parts', where: [{ path: 'id', op: 'eq', values: ['p1'] }] },
          ),
        ),
        ['l:a'],
      );
      testMatch.same(await keys(l, line({ path: 'parts', op: 'undefined' })), ['l:a', 'l:b']);
      assert.equal(
        await col.count([l, line({ path: 'qty', op: 'gte', values: [3] })], {
          isConsistent: true,
        }),
        2,
      );
      await assert.rejects(col.find({ where: [{ any: 'lines', where: [] }] }), DeveloperError);
    });

    test(`[document-t42] groups with values over numbers, HAVING, order, window and total`, async () => {
      await col.upsert('g:1', { t: 'g', c: 'x', n: 1, k: 'a' });
      await col.upsert('g:2', { t: 'g', c: 'x', n: 4 });
      await col.upsert('g:3', { t: 'g', c: 'y', n: 2 });
      await col.upsert('g:4', { t: 'g', c: 'y', n: '5' });
      await col.upsert('g:5', { t: 'g', c: 'z' });
      const where = [{ path: 't', op: 'eq', values: ['g'] }] as const;
      const values = [
        { as: 'lines', fn: 'count' },
        { as: 'total', fn: 'sum', path: 'n' },
        { as: 'mean', fn: 'avg', path: 'n' },
        { as: 'least', fn: 'min', path: 'n' },
        { as: 'most', fn: 'max', path: 'n' },
      ] as const;
      const all = await col.aggregate({
        where,
        groupBy: ['c'],
        values,
        orderBy: [{ by: 'c', direction: 'asc' }],
        isConsistent: true,
      });
      testMatch.same(all, {
        groups: [
          { keys: ['x'], values: { lines: 2, total: 5, mean: 2.5, least: 1, most: 4 } },
          { keys: ['y'], values: { lines: 2, total: 2, mean: 2, least: 2, most: 2 } },
          { keys: ['z'], values: { lines: 1, total: null, mean: null, least: null, most: null } },
        ],
        total: 3,
      });
      const having = await col.aggregate({
        where,
        groupBy: ['c'],
        values: [{ as: 'total', fn: 'sum', path: 'n' }],
        having: [{ as: 'total', op: 'gt', values: [2] }],
        isConsistent: true,
      });
      testMatch.same(having, { groups: [{ keys: ['x'], values: { total: 5 } }], total: 1 });
      const page = await col.aggregate({
        where: [...where, { path: 'n', op: 'not-null' }],
        groupBy: ['c'],
        values: [{ as: 'total', fn: 'sum', path: 'n' }],
        orderBy: [{ by: 'total', direction: 'desc' }],
        limit: 1,
        offset: 1,
        isConsistent: true,
      });
      testMatch.same(page, { groups: [{ keys: ['y'], values: { total: 2 } }], total: 2 });
      const whole = await col.aggregate({
        where,
        groupBy: [],
        values: [
          { as: 'lines', fn: 'count' },
          { as: 'tagged', fn: 'count', path: 'k' },
        ],
        isConsistent: true,
      });
      testMatch.same(whole, { groups: [{ keys: [], values: { lines: 5, tagged: 1 } }], total: 1 });
      const none = await col.aggregate({
        where: [{ path: 't', op: 'eq', values: ['none'] }],
        groupBy: [],
        values: [{ as: 'lines', fn: 'count' }],
        isConsistent: true,
      });
      testMatch.same(none.groups, [{ keys: [], values: { lines: 0 } }]);
      await assert.rejects(
        col.aggregate({ groupBy: ['c'], values, having: [{ as: 'nope', op: 'gt', values: [1] }] }),
        DeveloperError,
      );
      await assert.rejects(
        col.aggregate({ groupBy: ['c'], values, orderBy: [{ by: 'n', direction: 'asc' }] }),
        DeveloperError,
      );
    });

    test(`[document-t43] select returns only the paths asked, never through lists`, async () => {
      const found = await col.find({
        where: [q, { path: 'n', op: 'lte', values: [2] }],
        orderBy: [{ path: 'n', direction: 'asc' }],
        select: ['s', 'o.k', 'nope'],
        isConsistent: true,
      });
      testMatch.same(
        found.map((r) => [r.key, r.value]),
        [
          ['q:a', { s: 'apple', o: { k: 1 } }],
          ['q:b', { s: 'banana' }],
        ],
      );
      const whole = await col.find({
        where: [{ path: 's', op: 'eq', values: ['banana'] }],
        select: ['o', 'o.k'],
        isConsistent: true,
      });
      testMatch.same(
        whole.map((r) => r.value),
        [{ o: {} }],
      );
      const lists = await col.find({
        where: [{ path: 't', op: 'eq', values: ['l'] }],
        select: ['t', 'lines.sku'],
        isConsistent: true,
      });
      // l:a and l:b hold lists, l:c an object.
      testMatch.same(
        [...lists].sort((a, b) => a.key.localeCompare(b.key)).map((r) => [r.key, r.value]),
        [
          ['l:a', { t: 'l' }],
          ['l:b', { t: 'l' }],
          ['l:c', { t: 'l', lines: { sku: 'a' } }],
        ],
      );
      await assert.rejects(col.find({ select: ['a b'] }), DeveloperError);
    });

    test(`[document-t44] or: branches of AND lists, also with any and nested or`, async () => {
      await col.upsert('o:a', { t: 'o', owner: 'u1', lines: [{ sku: 'a' }] });
      await col.upsert('o:b', { t: 'o', owner: 'u2', shared: true });
      await col.upsert('o:c', { t: 'o', owner: 'u2', lines: [{ sku: 'b' }], s: 'xyz' });
      await col.upsert('o:d', { t: 'o', owner: 'u3' });
      const o = { path: 't', op: 'eq', values: ['o'] } as const;
      const owner = (id: string): DocumentWhere => ({ path: 'owner', op: 'eq', values: [id] });
      testMatch.same(await keys(o, { or: [[owner('u1')], [{ path: 'shared', op: 'true' }]] }), [
        'o:a',
        'o:b',
      ]);
      // A branch is an AND list.
      testMatch.same(
        await keys(o, {
          or: [[owner('u2'), { path: 'shared', op: 'undefined' }], [owner('u3')]],
        }),
        ['o:c', 'o:d'],
      );
      // An any and a condition the store may not answer itself (ends) inside a branch.
      testMatch.same(
        await keys(o, {
          or: [
            [{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }] }],
            [{ path: 's', op: 'ends', values: ['yz'] }],
          ],
        }),
        ['o:a', 'o:c'],
      );
      // A nested or, beside other conditions.
      testMatch.same(
        await keys(
          o,
          { path: 'owner', op: 'not-eq', values: ['u3'] },
          {
            or: [[{ or: [[owner('u1')], [owner('u3')]] }], [{ path: 'shared', op: 'true' }]],
          },
        ),
        ['o:a', 'o:b'],
      );
      assert.equal(
        await col.count([o, { or: [[owner('u1')], [owner('u2')]] }], { isConsistent: true }),
        3,
      );
      await assert.rejects(col.find({ where: [{ or: [[owner('u1')]] }] }), DeveloperError);
      await assert.rejects(col.find({ where: [{ or: [[owner('u1')], []] }] }), DeveloperError);
    });

    test(`[document-t45] a list index over the elements of a list field, used by intersects and includes`, async () => {
      const index = { name: `ix_${col.name}_tags`, fields: ['tags'], isList: true };
      await col.ensureIndex(index);
      await col.ensureIndex(index);
      testMatch.same(await keys(q, { path: 'tags', op: 'intersects', values: ['y', 'w'] }), [
        'q:a',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-intersects', values: ['x'] }), [
        'q:b',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'includes', values: ['y'] }), [
        'q:a',
        'q:c',
      ]);
      testMatch.same(await keys(q, { path: 'tags', op: 'not-includes', values: ['x', 'y'] }), [
        'q:b',
        'q:c',
      ]);
      const refused = [
        { ...index, fields: ['tags', 'n'] },
        { ...index, unique: true },
        { ...index, where: [{ path: 't', op: 'eq' as const, values: ['q'] }] },
      ];
      for (const wrong of refused) {
        await assert.rejects(col.ensureIndex(wrong), DeveloperError);
      }
    });

    test(`[document-t46] string operators and patterns take special characters as they are`, async () => {
      const hostile = `a'b"c\\d.e(f-g*h?i%j_k[l]m$n`;
      await col.upsert('h:1', { t: 'h', s: hostile });
      await col.upsert('h:2', { t: 'h', s: 'a-b.c' });
      await col.upsert('h:3', { t: 'h', s: "o'brien \\ (x)" });
      const h = { path: 't', op: 'eq', values: ['h'] } as const;
      const found = async (op: 'starts' | 'ends' | 'contains' | 'matches', value: string) =>
        keys(h, { path: 's', op, values: [value] });
      for (const char of ["'", '"', '\\', '.', '(', '-', '*', '?', '%', '_', '[', '$']) {
        const inHostile = hostile.includes(char) ? ['h:1'] : [];
        const others = ['h:2', 'h:3'].filter((k) =>
          (k === 'h:2' ? 'a-b.c' : "o'brien \\ (x)").includes(char),
        );
        testMatch.same(await found('contains', char), [...inHostile, ...others].sort(), char);
      }
      testMatch.same(await found('starts', `a'b"c\\d.`), ['h:1']);
      testMatch.same(await found('starts', 'a.'), []);
      testMatch.same(await found('ends', 'm$n'), ['h:1']);
      testMatch.same(await found('ends', '(x)'), ['h:3']);
      testMatch.same(await found('contains', '\\ ('), ['h:3']);
      testMatch.same(await found('contains', '.*'), []);
      // Special characters of regular expressions are literals in a wildcard pattern.
      testMatch.same(await found('matches', `a'b"c\\d.e(f-g*`), ['h:1']);
      testMatch.same(await found('matches', 'a?b?c'), ['h:2']);
      testMatch.same(await found('matches', 'a.b*'), []);
      testMatch.same(await found('matches', "o'brien \\ (?)"), ['h:3']);
      testMatch.same(await found('matches', '*[l]m$n'), ['h:1']);
      testMatch.same(await found('matches', '*(x)|*'), []);
    });

    test(`[document-t47] the key breaks ties of the order, so pages never overlap or skip`, async () => {
      for (const key of ['p:3', 'p:1', 'p:4', 'p:2']) {
        await col.upsert(key, { t: 'p', r: 1 });
      }
      const page = async (offset: number, isOrdered: boolean): Promise<string[]> =>
        (
          await col.find({
            where: [
              { path: 't', op: 'eq', values: ['p'] },
              { path: 'r', op: 'gte', values: [1] },
            ],
            ...(isOrdered ? { orderBy: [{ path: 'r', direction: 'asc' as const }] } : {}),
            limit: 1,
            offset,
            isConsistent: true,
          })
        ).map((r) => r.key);
      for (const isOrdered of [true, false]) {
        const pages: string[] = [];
        for (let offset = 0; offset < 4; offset++) {
          pages.push(...(await page(offset, isOrdered)));
        }
        // Without a sort a store keeps an order of its own, but still a total one.
        testMatch.same(isOrdered ? pages : [...pages].sort(), ['p:1', 'p:2', 'p:3', 'p:4']);
      }
    });

    test(`[document-t319] the group keys break ties of an order of groups, so pages of groups never overlap or skip`, async () => {
      // Written so that no group comes first by its key, neither in the store nor in a scan.
      for (const [i, [c, s]] of [
        ['d', 2],
        ['b', 1],
        ['d', 1],
        ['a', 2],
        ['c', 1],
        ['b', 2],
        ['a', 1],
        ['c', 2],
      ].entries()) {
        await col.upsert(`gt:${String(8 - i)}`, { t: 'gt', c, s });
      }
      const where = [{ path: 't', op: 'eq', values: ['gt'] }] as const;
      const values = [{ as: 'lines', fn: 'count' }] as const;
      const paged = async (
        groupBy: readonly string[],
        orderBy: readonly { by: string; direction: 'asc' | 'desc' }[],
        size: number,
      ): Promise<unknown[][]> => {
        const keys: unknown[][] = [];
        for (let offset = 0; offset < size; offset++) {
          const page = await col.aggregate({
            where,
            groupBy,
            values,
            ...(orderBy.length === 0 ? {} : { orderBy }),
            limit: 1,
            offset,
            isConsistent: true,
          });
          assert.equal(page.total, size);
          keys.push(...page.groups.map((g) => [...g.keys]));
        }
        return keys;
      };
      // Every group has two lines: the order says nothing, the group key says all.
      testMatch.same(await paged(['c'], [{ by: 'lines', direction: 'desc' }], 4), [
        ['a'],
        ['b'],
        ['c'],
        ['d'],
      ]);
      // The order names one of two group keys: the other one ends it, ascending.
      testMatch.same(await paged(['c', 's'], [{ by: 'c', direction: 'desc' }], 8), [
        ['d', 1],
        ['d', 2],
        ['c', 1],
        ['c', 2],
        ['b', 1],
        ['b', 2],
        ['a', 1],
        ['a', 2],
      ]);
      // A window without an order is in the order of the group keys.
      testMatch.same(await paged(['c'], [], 4), [['a'], ['b'], ['c'], ['d']]);
      // An order without a window too.
      const all = await col.aggregate({
        where,
        groupBy: ['s', 'c'],
        values,
        orderBy: [{ by: 'lines', direction: 'asc' }],
        isConsistent: true,
      });
      testMatch.same(
        all.groups.map((g) => g.keys),
        [
          [1, 'a'],
          [1, 'b'],
          [1, 'c'],
          [1, 'd'],
          [2, 'a'],
          [2, 'b'],
          [2, 'c'],
          [2, 'd'],
        ],
      );
    });

    test(`[document-t320] a descending order with ties pages without overlap or skip, ties by the key descending`, async () => {
      for (const [key, r] of [
        ['v:3', 2],
        ['v:1', 2],
        ['v:5', 1],
        ['v:4', 2],
        ['v:2', 2],
        ['v:6', 3],
      ] as const) {
        await col.upsert(key, { t: 'v', r });
      }
      const pages: string[] = [];
      for (let offset = 0; offset < 6; offset += 2) {
        const page = await col.find({
          where: [
            { path: 't', op: 'eq', values: ['v'] },
            { path: 'r', op: 'gte', values: [1] },
          ],
          orderBy: [{ path: 'r', direction: 'desc' }],
          limit: 2,
          offset,
          isConsistent: true,
        });
        pages.push(...page.map((r) => r.key));
      }
      // The key ends the order in the direction of its last term, in every store: the ties of a
      // descending order come greater key first.
      testMatch.same(pages, ['v:6', 'v:4', 'v:3', 'v:2', 'v:1', 'v:5']);
    });

    test(`[document-t330] the key ends an order in the direction of its last term: a descending read is the ascending one reversed, and pages by offset and by after equal the whole read in both directions, over ties cut by every page border`, async () => {
      // Three order values of five documents each, so a page of 4 or 7 is cut inside the ties.
      const ids = Array.from({ length: 15 }, (_v, i) => `kd:${String(i).padStart(2, '0')}`);
      // Written in no order of the keys.
      for (const i of ids.map((_id, n) => (n * 4 + 3) % ids.length)) {
        await col.upsert(ids[i] ?? '', {
          t: 'kd',
          r: Math.floor(i / 5) + 1,
          w: i % 2 === 0 ? 'a' : 'b',
        });
      }
      const where: DocumentWhere[] = [
        { path: 't', op: 'eq', values: ['kd'] },
        { path: 'r', op: 'gte', values: [1] },
        { path: 'w', op: 'in', values: ['a', 'b'] },
      ];
      const whole = async (orderBy: readonly DocumentOrder[]): Promise<string[]> =>
        (await col.find({ where, orderBy, isConsistent: true })).map((r) => r.key);
      const cases: (readonly [DocumentOrder[], DocumentOrder[]])[] = [
        [[{ path: 'r', direction: 'asc' }], [{ path: 'r', direction: 'desc' }]],
        [
          [
            { path: 'r', direction: 'asc' },
            { path: 'w', direction: 'asc' },
          ],
          [
            { path: 'r', direction: 'desc' },
            { path: 'w', direction: 'desc' },
          ],
        ],
      ];
      for (const [ascending, descending] of cases) {
        const up = await whole(ascending);
        const down = await whole(descending);
        testMatch.same([...up].sort(), ids);
        // Record for record the reverse: the ties too.
        testMatch.same(down, [...up].reverse());
        for (const [orderBy, expected] of [
          [ascending, up],
          [descending, down],
        ] as const) {
          for (const limit of [1, 4, 7]) {
            const byOffset: string[] = [];
            for (let offset = 0; offset < ids.length; offset += limit) {
              const page = await col.find({ where, orderBy, limit, offset, isConsistent: true });
              byOffset.push(...page.map((r) => r.key));
            }
            testMatch.same(byOffset, expected);
            testMatch.same(await pagedAfter(where, orderBy, limit), expected);
          }
        }
      }
      // The order itself: ascending by the key among equal values, so descending by it reversed.
      testMatch.same(await whole([{ path: 'r', direction: 'asc' }]), ids);
      testMatch.same(await whole([{ path: 'r', direction: 'desc' }]), [...ids].reverse());
      // A place no document has (its document is gone): descending, the smaller keys of the tie
      // come after it, then the smaller order values.
      const gone = await col.find({
        where,
        orderBy: [{ path: 'r', direction: 'desc' }],
        after: { values: [2], key: 'kd:07a' },
        limit: 4,
        isConsistent: true,
      });
      testMatch.same(
        gone.map((r) => r.key),
        ['kd:07', 'kd:06', 'kd:05', 'kd:04'],
      );
    });

    test(`[document-t331] of several terms in mixed directions the last one says the direction of the key, in pages by offset and by after too`, async () => {
      // Four documents per pair of order values: the ties of the last term are four keys long.
      const ids = Array.from({ length: 16 }, (_v, i) => `km:${String(i).padStart(2, '0')}`);
      const body = (i: number): { t: string; r: number; w: string } => ({
        t: 'km',
        r: i < 8 ? 1 : 2,
        w: i % 8 < 4 ? 'a' : 'b',
      });
      for (const i of ids.map((_id, n) => (n * 5 + 2) % ids.length)) {
        await col.upsert(ids[i] ?? '', body(i));
      }
      const where: DocumentWhere[] = [
        { path: 't', op: 'eq', values: ['km'] },
        { path: 'r', op: 'gte', values: [1] },
        { path: 'w', op: 'in', values: ['a', 'b'] },
      ];
      const sign = (direction: 'asc' | 'desc'): number => (direction === 'asc' ? 1 : -1);
      for (const [first, last] of [
        ['asc', 'desc'],
        ['desc', 'asc'],
      ] as const) {
        const orderBy: DocumentOrder[] = [
          { path: 'r', direction: first },
          { path: 'w', direction: last },
        ];
        const expected = ids
          .map((key, i) => ({ key, ...body(i) }))
          .sort(
            (a, b) =>
              sign(first) * (a.r - b.r) ||
              sign(last) * (a.w < b.w ? -1 : a.w > b.w ? 1 : 0) ||
              sign(last) * (a.key < b.key ? -1 : 1),
          )
          .map((d) => d.key);
        const whole = (await col.find({ where, orderBy, isConsistent: true })).map((r) => r.key);
        testMatch.same(whole, expected);
        for (const limit of [3, 5]) {
          const byOffset: string[] = [];
          for (let offset = 0; offset < ids.length; offset += limit) {
            const page = await col.find({ where, orderBy, limit, offset, isConsistent: true });
            byOffset.push(...page.map((r) => r.key));
          }
          testMatch.same(byOffset, expected);
          testMatch.same(await pagedAfter(where, orderBy, limit), expected);
        }
      }
    });

    test(`[document-t324] pages by after hold every document once in the order of the query: over ties, mixed directions, missing and null values`, async () => {
      // In the order of `g` ascending (missing, null, the numbers), ties by key. One type per
      // field: how values of different types sort among each other is the store's own.
      const g = [undefined, undefined, null, null, 1, 1, 1, 2, 2, 3, 3, 4];
      const s = ['x', 'y', 'y', 'x', undefined, 'x', 'y', null, 'x', 'y', 'x', 'x'];
      const ids = g.map((_v, i) => `ks:${String(i).padStart(2, '0')}`);
      // Written in no order of the keys.
      for (const i of ids.map((_id, n) => (n * 5 + 2) % ids.length)) {
        await col.upsert(ids[i] ?? '', {
          t: 'ks',
          ...(g[i] === undefined ? {} : { g: g[i] }),
          ...(s[i] === undefined ? {} : { s: s[i] }),
        });
      }
      const where = [{ path: 't', op: 'eq', values: ['ks'] }] as const;
      const orders: DocumentOrder[][] = [
        [{ path: 'g', direction: 'asc' }],
        [{ path: 'g', direction: 'desc' }],
        [
          { path: 'g', direction: 'asc' },
          { path: 's', direction: 'desc' },
        ],
        [
          { path: 'g', direction: 'desc' },
          { path: 's', direction: 'asc' },
        ],
        [
          { path: 's', direction: 'desc' },
          { path: 'g', direction: 'asc' },
        ],
      ];
      for (const orderBy of orders) {
        const whole = (await col.find({ where, orderBy, isConsistent: true })).map((r) => r.key);
        testMatch.same([...whole].sort(), ids);
        for (const limit of [1, 5]) {
          // The pages, one after the other, are the whole read: none skipped, none repeated.
          testMatch.same(await pagedAfter(where, orderBy, limit), whole);
        }
      }
      // The order itself: a missing value first, the key last, ascending.
      testMatch.same(await pagedAfter(where, orders[0] ?? [], 5), ids);
    });

    test(`[document-t325] pages by after follow the order the store itself writes: fields with conditions, descending ties, an inequality on a field the order does not name`, async () => {
      // Every document has the order fields, and the conditions name them: the stores that sort
      // only such fields themselves (Firestore, Cosmos DB) answer these pages in the store.
      const ids = Array.from({ length: 12 }, (_v, i) => `kn:${String(i).padStart(2, '0')}`);
      for (const i of ids.map((_id, n) => (n * 7 + 3) % ids.length)) {
        await col.upsert(ids[i] ?? '', {
          t: 'kn',
          r: Math.floor(i / 4) + 1,
          w: i % 3 === 0 ? 'b' : 'a',
          n: i,
        });
      }
      const base: DocumentWhere[] = [
        { path: 't', op: 'eq', values: ['kn'] },
        { path: 'r', op: 'gte', values: [1] },
      ];
      const named: DocumentWhere[] = [...base, { path: 'w', op: 'in', values: ['a', 'b'] }];
      const cases: (readonly [DocumentWhere[], DocumentOrder[]])[] = [
        [base, [{ path: 'r', direction: 'asc' }]],
        [base, [{ path: 'r', direction: 'desc' }]],
        [
          named,
          [
            { path: 'r', direction: 'desc' },
            { path: 'w', direction: 'asc' },
          ],
        ],
        [
          named,
          [
            { path: 'w', direction: 'asc' },
            { path: 'r', direction: 'desc' },
          ],
        ],
        // An inequality on `n`, which the order does not name: Firestore sorts by it before the id.
        [[...base, { path: 'n', op: 'gte', values: [2] }], [{ path: 'r', direction: 'desc' }]],
      ];
      for (const [where, orderBy] of cases) {
        const whole = (await col.find({ where, orderBy, isConsistent: true })).map((r) => r.key);
        assert.ok(whole.length >= 10);
        for (const limit of [1, 3, 20]) {
          testMatch.same(await pagedAfter(where, orderBy, limit), whole);
        }
      }
      // Ascending, the ties come by the key ascending in every store (descending: document-t330).
      testMatch.same(await pagedAfter(base, [{ path: 'r', direction: 'asc' }], 5), ids);
    });

    test(`[document-t326] a document that leaves an earlier page, or the document of the place itself, moves no page by after: nothing skipped, nothing repeated`, async () => {
      const ids = Array.from({ length: 14 }, (_v, i) => `kl:${String(i).padStart(2, '0')}`);
      for (const i of ids.map((_id, n) => (n * 3 + 1) % ids.length)) {
        // Two order values of seven documents each: every page is cut inside a run of equal ones.
        await col.upsert(ids[i] ?? '', { t: 'kl', rank: i < 7 ? 1 : 2 });
      }
      const where: DocumentWhere[] = [
        { path: 't', op: 'eq', values: ['kl'] },
        { path: 'rank', op: 'gte', values: [1] },
      ];
      const orderBy = [{ path: 'rank', direction: 'asc' }] as const;
      const found = await pagedAfter(where, orderBy, 4, async (page, round) => {
        if (round === 0) {
          // The first document read is removed, and the second leaves the conditions.
          await col.remove(page[0] ?? '');
          await col.upsert(page[1] ?? '', { t: 'gone', rank: 1 });
        }
        if (round === 1) {
          // The document of the place itself is removed: the next page still starts behind it.
          await col.remove(page.at(-1) ?? '');
        }
        if (round === 2) {
          // A document written before the place is not read; one behind it is.
          await col.upsert('kl:00a', { t: 'kl', rank: 1 });
          await col.upsert('kl:99', { t: 'kl', rank: 2 });
        }
      });
      // Every document of the start once, in order, and the one written behind the place.
      testMatch.same(found, [...ids, 'kl:99']);
      // By offset the same loop skips documents: the ones that left moved the others up.
      const byOffset: string[] = [];
      for (let offset = 0; offset < 20; offset += 4) {
        const page = await col.find({ where, orderBy, limit: 4, offset, isConsistent: true });
        byOffset.push(...page.map((r) => r.key));
        if (offset === 0) {
          await col.remove(page[0]?.key ?? '');
        }
      }
      assert.ok(!byOffset.includes('kl:05'), byOffset.join(', '));
    });

    test(`[document-t327] after is refused without an orderBy, with an offset, and with a place that is not one of the order; the place of a document holds its order values, undefined for a missing one, and its key`, async () => {
      const orderBy = [{ path: 'rank', direction: 'asc' }] as const;
      const after = { values: [1], key: 'kl:02' };
      const refused = async (query: Parameters<DocumentCollection['find']>[0]): Promise<void> => {
        const error = await col.find(query).then(
          () => undefined,
          (e: unknown) => e,
        );
        assert.ok(error instanceof DeveloperError);
        assert.equal(error.code, 'leyyo.document.invalid-after');
      };
      await refused({ after });
      await refused({ orderBy, after, offset: 0 });
      await refused({ orderBy, after, limit: 5, offset: 10 });
      // One value per order term, and a key.
      await refused({ orderBy, after: { values: [], key: 'kl:02' } });
      await refused({ orderBy, after: { values: [1, 2], key: 'kl:02' } });
      await refused({ orderBy, after: { values: [1], key: '' } });
      await refused({ orderBy, after: { values: [Number.NaN], key: 'kl:02' } });
      await refused({ orderBy, after: { values: [new Date(0)], key: 'kl:02' } });
      // The helper: the place of a document, and a document against a place.
      const terms: DocumentOrder[] = [
        { path: 'rank', direction: 'asc' },
        { path: 'at.day', direction: 'desc' },
        { path: 'none', direction: 'asc' },
        { path: 'tags', direction: 'asc' },
      ];
      const tags = ['a'];
      const place = documentMatcher.position(
        { key: 'a', value: { rank: 2, at: { day: null }, tags } },
        terms,
      );
      testMatch.same(place, { values: [2, null, undefined, ['a']], key: 'a' });
      // A copy: the place does not change with the document.
      tags.push('b');
      testMatch.same(place.values[3], ['a']);
      // A document against a place, by the order values alone: before, at, after.
      const at = (value: Record<string, unknown>): number =>
        Math.sign(documentMatcher.comparePlace(value, place, terms.slice(0, 3)));
      assert.equal(at({ rank: 1 }), -1);
      assert.equal(at({ rank: 2, at: { day: null } }), 0);
      // Descending, a value comes before null and a missing field after it.
      assert.equal(at({ rank: 2, at: { day: 5 } }), -1);
      assert.equal(at({ rank: 2 }), 1);
      assert.equal(at({ rank: 2, at: { day: null }, none: 0 }), 1);
      assert.equal(at({ rank: 3 }), 1);
    });

    test(`[document-t328] after reads to the end without a limit, keeps a select, takes a place no document has, and one whose value is a list or an object`, async () => {
      const ids = Array.from({ length: 8 }, (_v, i) => `kp:${String(i)}`);
      for (const i of [5, 2, 7, 0, 3, 6, 1, 4]) {
        await col.upsert(ids[i] ?? '', {
          t: 'kp',
          r: Math.floor(i / 2) * 10,
          s: `s${String(i)}`,
          list: [1, 2],
          box: { a: 1 },
        });
      }
      const where: DocumentWhere[] = [
        { path: 't', op: 'eq', values: ['kp'] },
        { path: 'r', op: 'gte', values: [0] },
      ];
      const orderBy = [{ path: 'r', direction: 'asc' }] as const;
      const all = await col.find({ where, orderBy, isConsistent: true });
      testMatch.same(
        all.map((r) => r.key),
        ids,
      );
      // The last place of all has nothing after it.
      const last = all.at(-1);
      assert.ok(last !== undefined);
      testMatch.same(
        await col.find({
          where,
          orderBy,
          after: documentMatcher.position(last, orderBy),
          isConsistent: true,
        }),
        [],
      );
      // Without a limit: every document after the place. With a select: only its paths come, the
      // place needs no order value of the documents read.
      const third = all[2];
      assert.ok(third !== undefined);
      const rest = await col.find({
        where,
        orderBy,
        after: documentMatcher.position(third, orderBy),
        select: ['s'],
        isConsistent: true,
      });
      testMatch.same(
        rest.map((r) => [r.key, r.value]),
        ids.slice(3).map((id, i) => [id, { s: `s${String(i + 3)}` }]),
      );
      // A place no document has: between two order values, before all, a key between two keys.
      const from = async (after: DocumentAfter, limit?: number): Promise<string[]> =>
        (
          await col.find({
            where,
            orderBy,
            after,
            ...(limit === undefined ? {} : { limit }),
            isConsistent: true,
          })
        ).map((r) => r.key);
      testMatch.same(await from({ values: [15], key: 'zz' }, 3), ['kp:4', 'kp:5', 'kp:6']);
      testMatch.same(await from({ values: [-1], key: 'zz' }, 2), ['kp:0', 'kp:1']);
      testMatch.same(await from({ values: [10], key: 'kp:2x' }, 2), ['kp:3', 'kp:4']);
      testMatch.same(await from({ values: [10], key: 'a' }, 2), ['kp:2', 'kp:3']);
      testMatch.same(await from({ values: [30], key: 'kp:7' }), []);
      // A list and an object as order values, the same in every document, so the keys decide.
      for (const path of ['list', 'box']) {
        const order: DocumentOrder[] = [{ path, direction: 'asc' }];
        const only: DocumentWhere[] = [{ path: 't', op: 'eq', values: ['kp'] }];
        for (const limit of [3, 8]) {
          testMatch.same(await pagedAfter(only, order, limit), ids);
        }
      }
    });
  });

  describe(`transactions`, () => {
    test(`[document-t48] commits every write of the work`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await col.store.transaction(async (tx) => {
        await tx.insert(col, 't1', { v: 1 });
        await tx.insert(col, 't2', { v: 2 });
        const read = await tx.get(col, 'k2');
        if (read !== undefined) {
          await tx.replace(col, read, { a: 'tx' });
        }
      });
      testMatch.same(
        (await col.getMany(['t1', 't2'])).map((r) => r?.value),
        [{ v: 1 }, { v: 2 }],
      );
      testMatch.same((await col.get('k2'))?.value, { a: 'tx' });
    });

    test(`[document-t49] a failing write rolls back the others and comes out as it was`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 't3', { v: 3 });
          const read = await tx.get(col, 't1');
          if (read !== undefined) {
            await tx.remove(col, read);
          }
          await tx.insert(col, 't2', { v: 'again' });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof DocumentExistsError);
      assert.equal(await col.exists('t3'), false);
      assert.equal(await col.exists('t1'), true);
    });

    test(`[document-t50] a failed transaction keeps the writes others made meanwhile`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await col.insert('o1', { v: 1 });
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 't4', { v: 4 });
          // Another caller writes outside the transaction before it fails.
          await col.remove('o1');
          await col.insert('o2', { v: 2 });
          await tx.insert(col, 't2', { v: 'again' });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof DocumentExistsError);
      assert.equal(await col.exists('t4'), false);
      assert.equal(await col.exists('o1'), false);
      assert.equal(await col.exists('o2'), true);
    });

    test(`[document-t51] a store without transactions refuses one`, async (ctx) => {
      if (col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await assert.rejects(
        col.store.transaction(() => Promise.resolve()),
        DeveloperError,
      );
    });

    test(`[document-t52] the work's own error comes out as it was thrown, and rolls back`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      // A native error of the work's own code (bad JSON), not of the store: never mapped.
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 't5', { v: 5 });
          return JSON.parse('{ not json') as unknown;
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof SyntaxError);
      assert.ok(!(error instanceof BaseError));
      assert.equal(await col.exists('t5'), false);
    });

    test(`[document-t317] a read of a transaction gives the CAS a read outside it gives`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await col.upsert('c1', { v: 1 });
      const outside = await col.get('c1');
      const inside = await col.store.transaction((tx) => tx.get(col, 'c1'));
      testMatch.same(inside?.value, { v: 1 });
      assert.equal(inside?.cas, outside?.cas);
    });
  });

  describe(`transactions that cross`, () => {
    test(`[document-t354] a document changed by another write since the transaction read it: the store runs the work again or says so, and the other write is never lost`, async (ctx) => {
      if (!col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await col.upsert('x1', { n: 0 });
      let others: Promise<unknown> | undefined;
      const error = await col.store
        .transaction(async (tx) => {
          const read = await tx.get(col, 'x1');
          assert.ok(read !== undefined);
          // Another caller; a store whose reads take a lock holds the write back until the end.
          others ??= col.upsert('x1', { n: 10 });
          await Promise.race([others, new Promise((resolve) => setTimeout(resolve, 500))]);
          await tx.replace(col, read, { n: Number(read.value['n']) + 1 });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      await others;
      if (error !== undefined) {
        assert.ok(
          error instanceof DocumentChangedError || error instanceof DocumentConflictError,
          JSON.stringify(error),
        );
      }
      // The work ran on the new value, was refused, or ended before the held back write.
      const n = (await col.get('x1'))?.value['n'];
      assert.ok(error === undefined ? n === 11 || n === 10 : n === 10, String(n));
    });
  });

  describe(`checks and failures`, () => {
    test(`[document-t53] refuses invalid keys, paths and conditions`, async () => {
      await assert.rejects(col.get(''), DeveloperError);
      await assert.rejects(col.find({ where: [{ path: 'a b', op: 'null' }] }), DeveloperError);
      await assert.rejects(col.find({ where: [{ path: 'a', op: 'eq' }] }), DeveloperError);
      await assert.rejects(
        col.find({ where: [{ path: 'a', op: 'gt', values: [1, 'x'] }] }),
        DeveloperError,
      );
      await assert.rejects(col.find({ limit: -1 }), DeveloperError);
      await assert.rejects(col.increment('c', { delta: 0 }), DeveloperError);
    });

    test(`[document-t54] refuses a regular expression the code does not allow, and long patterns`, async () => {
      const matches = (value: string, isRegexAllowed?: boolean) =>
        col.find({
          where: [
            {
              path: 's',
              op: 'matches',
              values: [value],
              ...(isRegexAllowed === undefined ? {} : { isRegexAllowed }),
            },
          ],
        });
      await assert.rejects(matches('/a|b/'), DocumentRegexRefusedError);
      await assert.rejects(matches('/a|b/', false), DocumentRegexRefusedError);
      await assert.rejects(matches('a'.repeat(101)), DocumentPatternLengthError);
      await assert.rejects(matches(`/${'a'.repeat(99)}/`, true), DocumentPatternLengthError);
      testMatch.same(await matches('a'.repeat(100)), []);
    });

    test(`[document-t226] refuses an allowed regular expression outside the linear subset, runs one inside it`, async () => {
      const matches = (value: string) =>
        col.find({ where: [{ path: 's', op: 'matches', values: [value], isRegexAllowed: true }] });
      for (const unsafe of ['/a|b/', '/(a+)+$/', '/a*a*a*b/', '/^(a?){28}a{28}$/', '/err.*/']) {
        await assert.rejects(matches(unsafe), DocumentRegexUnsafeError, unsafe);
      }
      testMatch.same(await matches('/^no such text \\d$/'), []);
    });

    test(`[document-t55] answers a ping while connected`, async () => {
      await assert.doesNotReject(col.store.ping());
    });

    test(`[document-t56] fails with DocumentUnavailableError once closed`, async () => {
      await target?.dispose?.();
      target = { collection: col };
      await col.store.close();
      await assert.rejects(col.get('k1'), DocumentUnavailableError);
      await assert.rejects(col.store.ping(), DocumentUnavailableError);
    });
  });
}

/**
 * Unique indexes, for every driver: `documentUniqueSuite(2, 5, create)` after `documentSuite`,
 * on a collection of its own. A store with `hasUniqueIndexes` must enforce them; one without must
 * refuse them.
 */
export function documentUniqueSuite(
  _file: number,
  _section: number,
  create: DocumentSuiteFactory,
): void {
  let target: DocumentSuiteTarget | undefined;
  let col: DocumentCollection;
  const hasUnique = (): boolean => col.store.capabilities.hasUniqueIndexes;
  const indexOf = async (call: Promise<unknown>): Promise<unknown> => {
    const error = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof DocumentExistsError);
    return error.params['index'];
  };

  describe(`unique indexes`, () => {
    beforeAll(async () => {
      target = await create(`unique_${String(process.pid)}_${String(Date.now())}`);
      col = target.collection;
    });

    afterAll(async () => {
      if (target === undefined) {
        return;
      }
      await target.dispose?.();
      await col.store.close();
    });

    const code = (): string => `ux_${col.name}_code`;
    const scopeSku = (): string => `ux_${col.name}_scope_sku`;

    test(`[document-t57] a second document with the values fails with the index; missing values and documents outside the condition do not count`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      const index = {
        name: code(),
        fields: ['code'],
        unique: true,
        where: [{ path: 'trashedAt', op: 'undefined' as const }],
      };
      await col.ensureIndex(index);
      await col.ensureIndex(index);
      await col.insert('a', { code: 'x' });
      assert.equal(await indexOf(col.insert('b', { code: 'x' })), code());
      assert.equal(await col.exists('b'), false);
      await col.insert('c', { other: 1 });
      await col.insert('d', { other: 2 });
      await col.insert('t', { code: 'x', trashedAt: '2026-11-07' });
    });

    test(`[document-t58] replace, patch and upsert are checked too`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('e', { code: 'y' });
      assert.equal(await indexOf(col.replace('e', { code: 'x' })), code());
      assert.equal(await indexOf(col.patch('e', { set: { code: 'x' } })), code());
      assert.equal(await indexOf(col.upsert('f', { code: 'x' })), code());
      testMatch.same((await col.get('e'))?.value, { code: 'y' });
      await col.replace('e', { code: 'y', more: true });
    });

    test(`[document-t59] a transaction that breaks it writes nothing`, async (ctx) => {
      if (!hasUnique() || !col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      const error = await col.store
        .transaction(async (tx) => {
          await tx.insert(col, 'g1', { code: 'w' });
          await tx.insert(col, 'g2', { code: 'x' });
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.ok(error instanceof DocumentExistsError);
      assert.equal(error.params['index'], code());
      testMatch.same(await col.getMany(['g1', 'g2']), [undefined, undefined]);
    });

    test(`[document-t60] several fields are unique together`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.ensureIndex({ name: scopeSku(), fields: ['scope', 'sku'], unique: true });
      await col.insert('h', { scope: 1, sku: 'z' });
      await col.insert('i', { scope: 2, sku: 'z' });
      await col.insert('n', { sku: 'z' });
      assert.equal(await indexOf(col.insert('j', { scope: 1, sku: 'z' })), scopeSku());
    });

    test(`[document-t206] a broken unique index names its fields, never the values`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('o', { scope: 3, sku: 'secret-sku' });
      const error = await col.insert('p', { scope: 3, sku: 'secret-sku' }).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof DocumentExistsError);
      assert.equal(error.params['index'], scopeSku());
      testMatch.same(error.fields, ['scope', 'sku']);
      assert.ok(!JSON.stringify(error.params).includes('secret-sku'));
      const taken = await col.insert('o', { other: 1 }).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(taken instanceof DocumentExistsError);
      testMatch.same(taken.fields, []);
    });

    test(`[document-t61] a removed document frees its values`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.remove('a');
      await col.insert('b', { code: 'x' });
      testMatch.same((await col.get('b'))?.value, { code: 'x' });
    });

    test(`[document-t62] an index the documents already break is not made`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('k', { dup: 1 });
      await col.insert('l', { dup: 1 });
      await assert.rejects(
        col.ensureIndex({ name: `ux_${col.name}_dup`, fields: ['dup'], unique: true }),
        DocumentExistsError,
      );
      await col.insert('m', { dup: 1 });
    });

    test(`[document-t63] a store without unique indexes refuses one`, async (ctx) => {
      if (hasUnique()) {
        ctx.skip();
      }
      await assert.rejects(
        col.ensureIndex({ name: `ux_${col.name}_code`, fields: ['code'], unique: true }),
        DeveloperError,
      );
    });
  });
}

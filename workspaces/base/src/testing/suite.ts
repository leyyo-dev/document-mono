import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BaseError, DeveloperError } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentPatternLengthError,
  DocumentRegexRefusedError,
  DocumentUnavailableError,
  type DocumentCollection,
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
export function documentSuite(file: number, create: DocumentSuiteFactory): void {
  const n = String(file);
  let target: DocumentSuiteTarget | undefined;
  let col: DocumentCollection;

  const keys = async (...where: DocumentWhere[]): Promise<string[]> =>
    (await col.find({ where, isConsistent: true })).map((r) => r.key).sort();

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

  describe(`[${n}.1] keys and values`, () => {
    it(`[${n}.1.1] inserts, reads and checks a document`, async () => {
      const cas = await col.insert('k1', { a: 1, nested: { b: 'x' } });
      expect(typeof cas).toBe('string');
      const found = await col.get('k1');
      expect(found?.value).toEqual({ a: 1, nested: { b: 'x' } });
      expect(found?.cas).toBe(cas);
      expect(await col.exists('k1')).toBe(true);
      expect(await col.get('nope')).toBeUndefined();
      expect(await col.exists('nope')).toBe(false);
    });

    it(`[${n}.1.2] refuses a second insert of a key`, async () => {
      await expect(col.insert('k1', { a: 2 })).rejects.toThrow(DocumentExistsError);
    });

    it(`[${n}.1.3] reads many documents in their order`, async () => {
      await col.insert('k2', { a: 2 });
      const found = await col.getMany(['k2', 'nope', 'k1']);
      expect(found.map((r) => r?.key)).toEqual(['k2', undefined, 'k1']);
    });

    it(`[${n}.1.4] replaces with the current CAS and refuses a stale one`, async () => {
      const read = await col.get('k2');
      const cas = await col.replace('k2', { a: 3 }, { cas: read?.cas ?? '' });
      expect((await col.get('k2'))?.value).toEqual({ a: 3 });
      await expect(col.replace('k2', { a: 4 }, { cas: read?.cas ?? '' })).rejects.toThrow(
        DocumentChangedError,
      );
      await col.replace('k2', { a: 5 }, { cas: cas ?? '' });
      await expect(col.replace('nope', { a: 1 })).rejects.toThrow(DocumentMissingError);
    });

    it(`[${n}.1.5] upserts a new and an existing document`, async () => {
      await col.upsert('k3', { a: 1 });
      await col.upsert('k3', { a: 2 });
      expect((await col.get('k3'))?.value).toEqual({ a: 2 });
    });

    it(`[${n}.1.6] patches fields; removing a missing one is fine`, async () => {
      await col.patch('k1', { set: { 'nested.c': true, d: [1] }, unset: ['a', 'gone', 'x.y'] });
      expect((await col.get('k1'))?.value).toEqual({ nested: { b: 'x', c: true }, d: [1] });
      await expect(col.patch('nope', { set: { a: 1 } })).rejects.toThrow(DocumentMissingError);
      await expect(col.patch('k1', { set: { a: 1 } }, { cas: '1' })).rejects.toThrow(
        DocumentChangedError,
      );
    });

    it(`[${n}.1.7] removes a document; a missing one is refused`, async () => {
      await col.remove('k3');
      expect(await col.exists('k3')).toBe(false);
      await expect(col.remove('k3')).rejects.toThrow(DocumentMissingError);
    });

    it(`[${n}.1.8] counts up a counter from its start`, async () => {
      expect(await col.increment('ctr', { initial: 100 })).toBe(100);
      expect(await col.increment('ctr')).toBe(101);
      expect(await col.increment('ctr', { delta: 5 })).toBe(106);
    });

    it(`[${n}.1.9] ensureCollection leaves an existing collection as it is`, async () => {
      await col.ensureCollection();
      await col.ensureCollection();
      expect(await col.exists('k1')).toBe(true);
    });

    it(`[${n}.1.10] find gives the CAS of each document, so a stale replace is refused`, async () => {
      await col.upsert('cas:1', { t: 'cas', a: 1 });
      const [found] = await col.find({
        where: [{ path: 't', op: 'eq', values: ['cas'] }],
        isConsistent: true,
      });
      expect(found?.cas).toEqual((await col.get('cas:1'))?.cas);
      await col.replace('cas:1', { t: 'cas', a: 2 }, { cas: found?.cas ?? '' });
      await expect(
        col.replace('cas:1', { t: 'cas', a: 3 }, { cas: found?.cas ?? '' }),
      ).rejects.toThrow(DocumentChangedError);
      expect((await col.get('cas:1'))?.value).toEqual({ t: 'cas', a: 2 });
    });

    it(`[${n}.1.11] refuses null as a document, as it refuses other values that are no object`, async () => {
      // Callers without types (JSON from a request) can pass null; it has no fields.
      const empty = null as never;
      await expect(col.insert('null:1', empty)).rejects.toThrow(DeveloperError);
      await expect(col.upsert('null:1', empty)).rejects.toThrow(DeveloperError);
      await col.insert('null:2', { a: 1 });
      await expect(col.replace('null:2', empty)).rejects.toThrow(DeveloperError);
      expect(await col.exists('null:1')).toBe(false);
      expect((await col.get('null:2'))?.value).toEqual({ a: 1 });
    });
  });

  describe(`[${n}.2] queries`, () => {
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

    it(`[${n}.2.1] null, undefined and booleans`, async () => {
      expect(await keys(q, { path: 'z', op: 'null' })).toEqual(['q:a']);
      expect(await keys(q, { path: 'b', op: 'not-null' })).toEqual(['q:a', 'q:b']);
      expect(await keys(q, { path: 'b', op: 'undefined' })).toEqual(['q:c', 'q:d']);
      expect(await keys(q, { path: 'z', op: 'not-undefined' })).toEqual(['q:a']);
      expect(await keys(q, { path: 'b', op: 'true' })).toEqual(['q:a']);
      expect(await keys(q, { path: 'b', op: 'false' })).toEqual(['q:b']);
    });

    it(`[${n}.2.2] equality skips missing fields, also for not-eq`, async () => {
      expect(await keys(q, { path: 'n', op: 'eq', values: [2] })).toEqual(['q:b']);
      expect(await keys(q, { path: 'b', op: 'not-eq', values: [true] })).toEqual(['q:b']);
      expect(await keys(q, { path: 'n', op: 'not-eq', values: [2] })).toEqual([
        'q:a',
        'q:c',
        'q:d',
      ]);
    });

    it(`[${n}.2.3] comparisons match only the value's type`, async () => {
      expect(await keys(q, { path: 'n', op: 'gt', values: [1] })).toEqual(['q:b', 'q:c']);
      expect(await keys(q, { path: 'n', op: 'gte', values: [2] })).toEqual(['q:b', 'q:c']);
      expect(await keys(q, { path: 'n', op: 'lt', values: [2] })).toEqual(['q:a']);
      expect(await keys(q, { path: 'n', op: 'lte', values: [2] })).toEqual(['q:a', 'q:b']);
      expect(await keys(q, { path: 'n', op: 'between', values: [2, 3] })).toEqual(['q:b', 'q:c']);
      expect(await keys(q, { path: 'n', op: 'not-between', values: [2, 3] })).toEqual(['q:a']);
      expect(await keys(q, { path: 'n', op: 'gte', values: ['0'] })).toEqual(['q:d']);
    });

    it(`[${n}.2.4] string operators`, async () => {
      expect(await keys(q, { path: 's', op: 'starts', values: ['b'] })).toEqual(['q:b']);
      expect(await keys(q, { path: 's', op: 'not-starts', values: ['b'] })).toEqual([
        'q:a',
        'q:c',
        'q:d',
      ]);
      expect(await keys(q, { path: 's', op: 'ends', values: ['rry'] })).toEqual(['q:c']);
      expect(await keys(q, { path: 's', op: 'not-ends', values: ['e'] })).toEqual([
        'q:b',
        'q:c',
        'q:d',
      ]);
      expect(await keys(q, { path: 's', op: 'contains', values: ['an'] })).toEqual(['q:b']);
      expect(await keys(q, { path: 's', op: 'not-contains', values: ['a'] })).toEqual(['q:c']);
      expect(await keys(q, { path: 's', op: 'starts', values: ['a*'] })).toEqual(['q:d']);
      expect(await keys(q, { path: 's', op: 'starts', values: ['a_'] })).toEqual([]);
    });

    it(`[${n}.2.5] patterns: wildcards over the whole string, or a regular expression`, async () => {
      expect(await keys(q, { path: 's', op: 'matches', values: ['b*a'] })).toEqual(['q:b']);
      expect(await keys(q, { path: 's', op: 'matches', values: ['?pple'] })).toEqual(['q:a']);
      expect(
        await keys(q, { path: 's', op: 'matches', values: ['/err/'], isRegexAllowed: true }),
      ).toEqual(['q:c']);
      expect(await keys(q, { path: 's', op: 'not-matches', values: ['*a*'] })).toEqual(['q:c']);
    });

    it(`[${n}.2.6] lists of values`, async () => {
      expect(await keys(q, { path: 's', op: 'in', values: ['apple', 'cherry'] })).toEqual([
        'q:a',
        'q:c',
      ]);
      expect(await keys(q, { path: 's', op: 'not-in', values: ['apple', 'cherry'] })).toEqual([
        'q:b',
        'q:d',
      ]);
    });

    it(`[${n}.2.7] arrays and objects`, async () => {
      expect(await keys(q, { path: 'tags', op: 'empty-array' })).toEqual(['q:b']);
      expect(await keys(q, { path: 'tags', op: 'not-empty-array' })).toEqual(['q:a', 'q:c']);
      expect(await keys(q, { path: 'tags', op: 'includes', values: ['x', 'y'] })).toEqual(['q:a']);
      expect(await keys(q, { path: 'tags', op: 'not-includes', values: ['x', 'y'] })).toEqual([
        'q:b',
        'q:c',
      ]);
      expect(await keys(q, { path: 'tags', op: 'intersects', values: ['y', 'w'] })).toEqual([
        'q:a',
        'q:c',
      ]);
      expect(await keys(q, { path: 'tags', op: 'not-intersects', values: ['x'] })).toEqual([
        'q:b',
        'q:c',
      ]);
      expect(await keys(q, { path: 'o', op: 'exists', values: ['k'] })).toEqual(['q:a']);
      expect(await keys(q, { path: 'o', op: 'not-exists', values: ['k'] })).toEqual(['q:b']);
      expect(await keys(q, { path: 'o.k', op: 'eq', values: [1] })).toEqual(['q:a']);
    });

    it(`[${n}.2.8] orders, pages and counts`, async () => {
      const found = await col.find({
        where: [q, { path: 'n', op: 'gte', values: [1] }],
        orderBy: [{ path: 'n', direction: 'desc' }],
        limit: 2,
        offset: 1,
        isConsistent: true,
      });
      expect(found.map((r) => r.key)).toEqual(['q:b', 'q:a']);
      expect(await col.count([q], { isConsistent: true })).toBe(4);
      expect(await col.count([q, { path: 'b', op: 'not-undefined' }], { isConsistent: true })).toBe(
        2,
      );
    });

    it(`[${n}.2.9] creates an index once`, async () => {
      const index = {
        name: `ix_${col.name}_t_n`,
        fields: ['t', 'n'],
        where: [{ path: 'b', op: 'undefined' as const }],
      };
      await expect(col.ensureIndex(index)).resolves.toBeUndefined();
      await expect(col.ensureIndex(index)).resolves.toBeUndefined();
    });

    it(`[${n}.2.10] any: one element of a list matches every condition, also nested`, async () => {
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
      expect(await keys(l, line({ path: 'sku', op: 'eq', values: ['a'] }))).toEqual(['l:a', 'l:b']);
      // The same element, not one of each.
      expect(
        await keys(
          l,
          line({ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt', values: [1] }),
        ),
      ).toEqual(['l:b']);
      expect(
        await keys(
          l,
          line(
            { path: 'sku', op: 'eq', values: ['b'] },
            { any: 'parts', where: [{ path: 'id', op: 'eq', values: ['p1'] }] },
          ),
        ),
      ).toEqual(['l:a']);
      expect(await keys(l, line({ path: 'parts', op: 'undefined' }))).toEqual(['l:a', 'l:b']);
      expect(
        await col.count([l, line({ path: 'qty', op: 'gte', values: [3] })], {
          isConsistent: true,
        }),
      ).toBe(2);
      await expect(col.find({ where: [{ any: 'lines', where: [] }] })).rejects.toThrow(
        DeveloperError,
      );
    });

    it(`[${n}.2.11] groups with values over numbers, HAVING, order, window and total`, async () => {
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
      expect(all).toEqual({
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
      expect(having).toEqual({ groups: [{ keys: ['x'], values: { total: 5 } }], total: 1 });
      const page = await col.aggregate({
        where: [...where, { path: 'n', op: 'not-null' }],
        groupBy: ['c'],
        values: [{ as: 'total', fn: 'sum', path: 'n' }],
        orderBy: [{ by: 'total', direction: 'desc' }],
        limit: 1,
        offset: 1,
        isConsistent: true,
      });
      expect(page).toEqual({ groups: [{ keys: ['y'], values: { total: 2 } }], total: 2 });
      const whole = await col.aggregate({
        where,
        groupBy: [],
        values: [
          { as: 'lines', fn: 'count' },
          { as: 'tagged', fn: 'count', path: 'k' },
        ],
        isConsistent: true,
      });
      expect(whole).toEqual({ groups: [{ keys: [], values: { lines: 5, tagged: 1 } }], total: 1 });
      const none = await col.aggregate({
        where: [{ path: 't', op: 'eq', values: ['none'] }],
        groupBy: [],
        values: [{ as: 'lines', fn: 'count' }],
        isConsistent: true,
      });
      expect(none.groups).toEqual([{ keys: [], values: { lines: 0 } }]);
      await expect(
        col.aggregate({ groupBy: ['c'], values, having: [{ as: 'nope', op: 'gt', values: [1] }] }),
      ).rejects.toThrow(DeveloperError);
      await expect(
        col.aggregate({ groupBy: ['c'], values, orderBy: [{ by: 'n', direction: 'asc' }] }),
      ).rejects.toThrow(DeveloperError);
    });

    it(`[${n}.2.12] select returns only the paths asked, never through lists`, async () => {
      const found = await col.find({
        where: [q, { path: 'n', op: 'lte', values: [2] }],
        orderBy: [{ path: 'n', direction: 'asc' }],
        select: ['s', 'o.k', 'nope'],
        isConsistent: true,
      });
      expect(found.map((r) => [r.key, r.value])).toEqual([
        ['q:a', { s: 'apple', o: { k: 1 } }],
        ['q:b', { s: 'banana' }],
      ]);
      const whole = await col.find({
        where: [{ path: 's', op: 'eq', values: ['banana'] }],
        select: ['o', 'o.k'],
        isConsistent: true,
      });
      expect(whole.map((r) => r.value)).toEqual([{ o: {} }]);
      const lists = await col.find({
        where: [{ path: 't', op: 'eq', values: ['l'] }],
        select: ['t', 'lines.sku'],
        isConsistent: true,
      });
      // l:a and l:b hold lists, l:c an object.
      expect(
        [...lists].sort((a, b) => a.key.localeCompare(b.key)).map((r) => [r.key, r.value]),
      ).toEqual([
        ['l:a', { t: 'l' }],
        ['l:b', { t: 'l' }],
        ['l:c', { t: 'l', lines: { sku: 'a' } }],
      ]);
      await expect(col.find({ select: ['a b'] })).rejects.toThrow(DeveloperError);
    });

    it(`[${n}.2.13] or: branches of AND lists, also with any and nested or`, async () => {
      await col.upsert('o:a', { t: 'o', owner: 'u1', lines: [{ sku: 'a' }] });
      await col.upsert('o:b', { t: 'o', owner: 'u2', shared: true });
      await col.upsert('o:c', { t: 'o', owner: 'u2', lines: [{ sku: 'b' }], s: 'xyz' });
      await col.upsert('o:d', { t: 'o', owner: 'u3' });
      const o = { path: 't', op: 'eq', values: ['o'] } as const;
      const owner = (id: string): DocumentWhere => ({ path: 'owner', op: 'eq', values: [id] });
      expect(await keys(o, { or: [[owner('u1')], [{ path: 'shared', op: 'true' }]] })).toEqual([
        'o:a',
        'o:b',
      ]);
      // A branch is an AND list.
      expect(
        await keys(o, {
          or: [[owner('u2'), { path: 'shared', op: 'undefined' }], [owner('u3')]],
        }),
      ).toEqual(['o:c', 'o:d']);
      // An any and a condition the store may not answer itself (ends) inside a branch.
      expect(
        await keys(o, {
          or: [
            [{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }] }],
            [{ path: 's', op: 'ends', values: ['yz'] }],
          ],
        }),
      ).toEqual(['o:a', 'o:c']);
      // A nested or, beside other conditions.
      expect(
        await keys(
          o,
          { path: 'owner', op: 'not-eq', values: ['u3'] },
          {
            or: [[{ or: [[owner('u1')], [owner('u3')]] }], [{ path: 'shared', op: 'true' }]],
          },
        ),
      ).toEqual(['o:a', 'o:b']);
      expect(
        await col.count([o, { or: [[owner('u1')], [owner('u2')]] }], { isConsistent: true }),
      ).toBe(3);
      await expect(col.find({ where: [{ or: [[owner('u1')]] }] })).rejects.toThrow(DeveloperError);
      await expect(col.find({ where: [{ or: [[owner('u1')], []] }] })).rejects.toThrow(
        DeveloperError,
      );
    });

    it(`[${n}.2.14] a list index over the elements of a list field, used by intersects and includes`, async () => {
      const index = { name: `ix_${col.name}_tags`, fields: ['tags'], isList: true };
      await col.ensureIndex(index);
      await col.ensureIndex(index);
      expect(await keys(q, { path: 'tags', op: 'intersects', values: ['y', 'w'] })).toEqual([
        'q:a',
        'q:c',
      ]);
      expect(await keys(q, { path: 'tags', op: 'not-intersects', values: ['x'] })).toEqual([
        'q:b',
        'q:c',
      ]);
      expect(await keys(q, { path: 'tags', op: 'includes', values: ['y'] })).toEqual([
        'q:a',
        'q:c',
      ]);
      expect(await keys(q, { path: 'tags', op: 'not-includes', values: ['x', 'y'] })).toEqual([
        'q:b',
        'q:c',
      ]);
      const refused = [
        { ...index, fields: ['tags', 'n'] },
        { ...index, unique: true },
        { ...index, where: [{ path: 't', op: 'eq' as const, values: ['q'] }] },
      ];
      for (const wrong of refused) {
        await expect(col.ensureIndex(wrong)).rejects.toThrow(DeveloperError);
      }
    });

    it(`[${n}.2.15] string operators and patterns take special characters as they are`, async () => {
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
        expect(await found('contains', char), char).toEqual([...inHostile, ...others].sort());
      }
      expect(await found('starts', `a'b"c\\d.`)).toEqual(['h:1']);
      expect(await found('starts', 'a.')).toEqual([]);
      expect(await found('ends', 'm$n')).toEqual(['h:1']);
      expect(await found('ends', '(x)')).toEqual(['h:3']);
      expect(await found('contains', '\\ (')).toEqual(['h:3']);
      expect(await found('contains', '.*')).toEqual([]);
      // Special characters of regular expressions are literals in a wildcard pattern.
      expect(await found('matches', `a'b"c\\d.e(f-g*`)).toEqual(['h:1']);
      expect(await found('matches', 'a?b?c')).toEqual(['h:2']);
      expect(await found('matches', 'a.b*')).toEqual([]);
      expect(await found('matches', "o'brien \\ (?)")).toEqual(['h:3']);
      expect(await found('matches', '*[l]m$n')).toEqual(['h:1']);
      expect(await found('matches', '*(x)|*')).toEqual([]);
    });

    it(`[${n}.2.16] the key breaks ties of the order, so pages never overlap or skip`, async () => {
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
        expect(isOrdered ? pages : [...pages].sort()).toEqual(['p:1', 'p:2', 'p:3', 'p:4']);
      }
    });
  });

  describe(`[${n}.3] transactions`, () => {
    it(`[${n}.3.1] commits every write of the work`, async (ctx) => {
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
      expect((await col.getMany(['t1', 't2'])).map((r) => r?.value)).toEqual([{ v: 1 }, { v: 2 }]);
      expect((await col.get('k2'))?.value).toEqual({ a: 'tx' });
    });

    it(`[${n}.3.2] a failing write rolls back the others and comes out as it was`, async (ctx) => {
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
      expect(error).toBeInstanceOf(DocumentExistsError);
      expect(await col.exists('t3')).toBe(false);
      expect(await col.exists('t1')).toBe(true);
    });

    it(`[${n}.3.3] a failed transaction keeps the writes others made meanwhile`, async (ctx) => {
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
      expect(error).toBeInstanceOf(DocumentExistsError);
      expect(await col.exists('t4')).toBe(false);
      expect(await col.exists('o1')).toBe(false);
      expect(await col.exists('o2')).toBe(true);
    });

    it(`[${n}.3.4] a store without transactions refuses one`, async (ctx) => {
      if (col.store.capabilities.hasTransactions) {
        ctx.skip();
      }
      await expect(col.store.transaction(() => Promise.resolve())).rejects.toThrow(DeveloperError);
    });

    it(`[${n}.3.5] the work's own error comes out as it was thrown, and rolls back`, async (ctx) => {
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
      expect(error).toBeInstanceOf(SyntaxError);
      expect(error).not.toBeInstanceOf(BaseError);
      expect(await col.exists('t5')).toBe(false);
    });
  });

  describe(`[${n}.4] checks and failures`, () => {
    it(`[${n}.4.1] refuses invalid keys, paths and conditions`, async () => {
      await expect(col.get('')).rejects.toThrow(DeveloperError);
      await expect(col.find({ where: [{ path: 'a b', op: 'null' }] })).rejects.toThrow(
        DeveloperError,
      );
      await expect(col.find({ where: [{ path: 'a', op: 'eq' }] })).rejects.toThrow(DeveloperError);
      await expect(
        col.find({ where: [{ path: 'a', op: 'gt', values: [1, 'x'] }] }),
      ).rejects.toThrow(DeveloperError);
      await expect(col.find({ limit: -1 })).rejects.toThrow(DeveloperError);
      await expect(col.increment('c', { delta: 0 })).rejects.toThrow(DeveloperError);
    });

    it(`[${n}.4.4] refuses a regular expression the code does not allow, and long patterns`, async () => {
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
      await expect(matches('/a|b/')).rejects.toThrow(DocumentRegexRefusedError);
      await expect(matches('/a|b/', false)).rejects.toThrow(DocumentRegexRefusedError);
      await expect(matches('a'.repeat(101))).rejects.toThrow(DocumentPatternLengthError);
      await expect(matches(`/${'a'.repeat(99)}/`, true)).rejects.toThrow(
        DocumentPatternLengthError,
      );
      await expect(matches('a'.repeat(100))).resolves.toEqual([]);
    });

    it(`[${n}.4.2] answers a ping while connected`, async () => {
      await expect(col.store.ping()).resolves.toBeUndefined();
    });

    it(`[${n}.4.3] fails with DocumentUnavailableError once closed`, async () => {
      await target?.dispose?.();
      target = { collection: col };
      await col.store.close();
      await expect(col.get('k1')).rejects.toThrow(DocumentUnavailableError);
      await expect(col.store.ping()).rejects.toThrow(DocumentUnavailableError);
    });
  });
}

/**
 * Unique indexes, for every driver: `documentUniqueSuite(2, 5, create)` after `documentSuite`,
 * on a collection of its own. A store with `hasUniqueIndexes` must enforce them; one without must
 * refuse them.
 */
export function documentUniqueSuite(
  file: number,
  section: number,
  create: DocumentSuiteFactory,
): void {
  const id = `${String(file)}.${String(section)}`;
  let target: DocumentSuiteTarget | undefined;
  let col: DocumentCollection;
  const hasUnique = (): boolean => col.store.capabilities.hasUniqueIndexes;
  const indexOf = async (call: Promise<unknown>): Promise<unknown> => {
    const error = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DocumentExistsError);
    return (error as DocumentExistsError).params['index'];
  };

  describe(`[${id}] unique indexes`, () => {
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

    it(`[${id}.1] a second document with the values fails with the index; missing values and documents outside the condition do not count`, async (ctx) => {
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
      expect(await indexOf(col.insert('b', { code: 'x' }))).toBe(code());
      expect(await col.exists('b')).toBe(false);
      await col.insert('c', { other: 1 });
      await col.insert('d', { other: 2 });
      await col.insert('t', { code: 'x', trashedAt: '2026-11-07' });
    });

    it(`[${id}.2] replace, patch and upsert are checked too`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('e', { code: 'y' });
      expect(await indexOf(col.replace('e', { code: 'x' }))).toBe(code());
      expect(await indexOf(col.patch('e', { set: { code: 'x' } }))).toBe(code());
      expect(await indexOf(col.upsert('f', { code: 'x' }))).toBe(code());
      expect((await col.get('e'))?.value).toEqual({ code: 'y' });
      await col.replace('e', { code: 'y', more: true });
    });

    it(`[${id}.3] a transaction that breaks it writes nothing`, async (ctx) => {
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
      expect(error).toBeInstanceOf(DocumentExistsError);
      expect((error as DocumentExistsError).params['index']).toBe(code());
      expect(await col.getMany(['g1', 'g2'])).toEqual([undefined, undefined]);
    });

    it(`[${id}.4] several fields are unique together`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.ensureIndex({ name: scopeSku(), fields: ['scope', 'sku'], unique: true });
      await col.insert('h', { scope: 1, sku: 'z' });
      await col.insert('i', { scope: 2, sku: 'z' });
      await col.insert('n', { sku: 'z' });
      expect(await indexOf(col.insert('j', { scope: 1, sku: 'z' }))).toBe(scopeSku());
    });

    it(`[${id}.5] a removed document frees its values`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.remove('a');
      await col.insert('b', { code: 'x' });
      expect((await col.get('b'))?.value).toEqual({ code: 'x' });
    });

    it(`[${id}.6] an index the documents already break is not made`, async (ctx) => {
      if (!hasUnique()) {
        ctx.skip();
      }
      await col.insert('k', { dup: 1 });
      await col.insert('l', { dup: 1 });
      await expect(
        col.ensureIndex({ name: `ux_${col.name}_dup`, fields: ['dup'], unique: true }),
      ).rejects.toThrow(DocumentExistsError);
      await col.insert('m', { dup: 1 });
    });

    it(`[${id}.7] a store without unique indexes refuses one`, async (ctx) => {
      if (hasUnique()) {
        ctx.skip();
      }
      await expect(
        col.ensureIndex({ name: `ux_${col.name}_code`, fields: ['code'], unique: true }),
      ).rejects.toThrow(DeveloperError);
    });
  });
}

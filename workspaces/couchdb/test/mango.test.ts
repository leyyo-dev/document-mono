import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import type { DocumentWhere } from '@leyyo/document';
import { couchdbMango } from '../src/mango.ts';

// The selectors are checked as text; the shared suite runs them on a real server.

/** The selector of `where` below the collection condition. */
const of = (...where: DocumentWhere[]): unknown => couchdbMango.selector('items', where);

describe('Mango selectors', () => {
  test('[document-t268] the collection comes first; values are under v; eq, not-eq, in and not-in compare whole values', () => {
    testMatch.same(of(), { $and: [{ c: { $eq: 'items' } }] });
    testMatch.same(of({ path: 'o.k', op: 'eq', values: [1] }), {
      $and: [{ c: { $eq: 'items' } }, { 'v.o.k': { $eq: 1 } }],
    });
    testMatch.same(of({ path: 'a', op: 'not-eq', values: ['x'] }), {
      $and: [
        { c: { $eq: 'items' } },
        { $and: [{ 'v.a': { $exists: true, $ne: null } }, { 'v.a': { $ne: 'x' } }] },
      ],
    });
    testMatch.same(of({ path: 'a', op: 'in', values: [1, 2] }), {
      $and: [
        { c: { $eq: 'items' } },
        { $and: [{ 'v.a': { $in: [1, 2] } }, { $not: { 'v.a': { $type: 'array' } } }] },
      ],
    });
    testMatch.same(of({ path: 'a', op: 'not-in', values: [1, 'x'] }), {
      $and: [
        { c: { $eq: 'items' } },
        {
          $and: [
            { 'v.a': { $exists: true, $ne: null } },
            { 'v.a': { $ne: 1 } },
            { 'v.a': { $ne: 'x' } },
          ],
        },
      ],
    });
  });

  test('[document-t269] number ranges keep to numbers; texts are escaped regex literals; lists use $all and $size', () => {
    testMatch.same(of({ path: 'n', op: 'between', values: [1, 5] }), {
      $and: [{ c: { $eq: 'items' } }, { 'v.n': { $type: 'number', $gte: 1, $lte: 5 } }],
    });
    testMatch.same(of({ path: 's', op: 'starts', values: ['a.b(c'] }), {
      $and: [{ c: { $eq: 'items' } }, { 'v.s': { $regex: '^a\\.b\\(c' } }],
    });
    testMatch.same(of({ path: 's', op: 'not-ends', values: ['x'] }), {
      $and: [
        { c: { $eq: 'items' } },
        { $and: [{ 'v.s': { $type: 'string' } }, { $not: { 'v.s': { $regex: 'x\\z' } } }] },
      ],
    });
    testMatch.same(of({ path: 't', op: 'intersects', values: ['a', 'b'] }), {
      $and: [
        { c: { $eq: 'items' } },
        { $or: [{ 'v.t': { $all: ['a'] } }, { 'v.t': { $all: ['b'] } }] },
      ],
    });
    testMatch.same(of({ path: 't', op: 'empty-array' }), {
      $and: [{ c: { $eq: 'items' } }, { 'v.t': { $size: 0 } }],
    });
  });

  test('[document-t270] string ranges, matches and exists are left to the base', () => {
    const native: DocumentWhere = { path: 'n', op: 'gt', values: [1] };
    const rest: DocumentWhere[] = [
      { path: 's', op: 'gt', values: ['a'] },
      { path: 's', op: 'matches', values: ['a*'] },
      { path: 'o', op: 'exists', values: ['k'] },
    ];
    const split = couchdbMango.split([native, ...rest]);
    assert.deepEqual(split.native, [native]);
    assert.deepEqual(split.rest, rest);
  });

  test('[document-t271] any becomes $elemMatch with paths of the element; with undefined it is left to the base', () => {
    const any: DocumentWhere = { any: 'parts', where: [{ path: 'id', op: 'eq', values: ['p1'] }] };
    testMatch.same(of(any), {
      $and: [
        { c: { $eq: 'items' } },
        { 'v.parts': { $elemMatch: { $and: [{ id: { $eq: 'p1' } }] } } },
      ],
    });
    const missing: DocumentWhere = {
      any: 'parts',
      where: [{ or: [[{ path: 'id', op: 'undefined' }]] }],
    };
    assert.deepEqual(couchdbMango.split([missing]).rest, [missing]);
  });

  test('[document-t272] or becomes $or of $and branches, native only when every branch is', () => {
    const or: DocumentWhere = {
      or: [[{ path: 'a', op: 'true' }], [{ path: 'b', op: 'null' }]],
    };
    testMatch.same(of(or), {
      $and: [
        { c: { $eq: 'items' } },
        { $or: [{ $and: [{ 'v.a': { $eq: true } }] }, { $and: [{ 'v.b': { $type: 'null' } }] }] },
      ],
    });
    const mixed: DocumentWhere = {
      or: [[{ path: 'a', op: 'true' }], [{ path: 'b', op: 'matches', values: ['x*'] }]],
    };
    assert.deepEqual(couchdbMango.split([mixed]).rest, [mixed]);
  });
});

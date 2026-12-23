import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { MongoFilter } from '../src/filter.ts';

/** The field `field` of the object at `input`, missing when `input` is not an object. */
const field = (name: string, input: unknown): unknown => ({
  $let: {
    vars: { o: input },
    in: {
      $cond: [
        { $eq: [{ $type: '$$o' }, 'object'] },
        { $getField: { field: name, input: '$$o' } },
        '$$REMOVE',
      ],
    },
  },
});

describe('MongoDB filter', () => {
  test('[document-t333] a keyset page compares _id in the direction of the last order term: $gt ascending, $lt descending', () => {
    const last = (orderBy: Parameters<MongoFilter['after']>[0]): unknown => {
      const written = new MongoFilter().after(orderBy, {
        values: orderBy.map(() => 5),
        key: 'k1',
      }) as { $and: [unknown, { $or: { $and?: unknown[] }[] }] };
      // The last branch of the ladder: every term at the place, then the key.
      return written.$and[1].$or.at(-1)?.$and?.at(-1);
    };
    testMatch.same(last([{ path: 'g', direction: 'asc' }]), { _id: { $gt: 'k1' } });
    testMatch.same(last([{ path: 'g', direction: 'desc' }]), { _id: { $lt: 'k1' } });
    testMatch.same(
      last([
        { path: 'g', direction: 'desc' },
        { path: 'h', direction: 'asc' },
      ]),
      { _id: { $gt: 'k1' } },
    );
    testMatch.same(
      last([
        { path: 'g', direction: 'asc' },
        { path: 'h', direction: 'desc' },
      ]),
      { _id: { $lt: 'k1' } },
    );
  });

  test('[document-t247] every condition is an exact $expr: its path never steps into arrays and a comparison checks the type first', () => {
    // The loose match before it only lets MongoDB use an index; the $expr decides.
    testMatch.same(new MongoFilter().filter([{ path: 'a.tags', op: 'eq', values: ['x'] }]), {
      $and: [
        { 'a.tags': { $eq: 'x' } },
        {
          $expr: {
            $and: [
              {
                $let: {
                  vars: { x: field('tags', field('a', '$$CURRENT')) },
                  in: { $eq: ['$$x', { $literal: 'x' }] },
                },
              },
            ],
          },
        },
      ],
    });
    const compared = new MongoFilter().filter([{ path: 'n', op: 'gt', values: [1] }]);
    testMatch.same(compared, {
      $and: [
        { n: { $gt: 1 } },
        {
          $expr: {
            $and: [
              {
                $let: {
                  vars: { x: field('n', '$$CURRENT') },
                  in: { $cond: [{ $isNumber: '$$x' }, { $gt: ['$$x', { $literal: 1 }] }, false] },
                },
              },
            ],
          },
        },
      ],
    });
    assert.doesNotMatch(JSON.stringify(compared), /"\$n"/);
  });
});

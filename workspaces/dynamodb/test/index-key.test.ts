import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { dynamoIndexKey } from '../src/index-key.ts';
import { dynamoIndexPlanner, type DynamoIndex } from '../src/index-planner.ts';

const copyOf = (value: unknown): string => dynamoIndexKey.encode(value) ?? '';

describe('index keys', () => {
  test('[document-t276] the copies of numbers sort as the numbers do, those of texts as the texts, each type apart', () => {
    const numbers = [
      -1e300,
      -5.5,
      -1,
      -Number.MIN_VALUE,
      0,
      Number.MIN_VALUE,
      0.1,
      1,
      2,
      10,
      1e300,
    ];
    const copies = numbers.map(copyOf);
    assert.deepEqual([...copies].sort(), copies);
    assert.equal(copyOf(-0), copyOf(0));
    assert.deepEqual(['b', 'B', 'a', '', 'ab', 'é'].map(copyOf).sort(), [
      's:',
      's:B',
      's:a',
      's:ab',
      's:b',
      's:é',
    ]);
    assert.deepEqual([copyOf(true), copyOf(false)], ['b:1', 'b:0']);
    // Every copy of a type lies inside the range of the type.
    for (const [type, values] of [
      ['n', numbers],
      ['s', ['', 'zzz', '\u{10FFFF}']],
    ] as const) {
      const [first, end] = dynamoIndexKey.rangeOf(type);
      for (const value of values) {
        assert.ok(first <= copyOf(value) && copyOf(value) < end, String(value));
      }
    }
    for (const none of [null, undefined, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.equal(dynamoIndexKey.encode(none), undefined);
    }
  });

  test('[document-t277] a long text is cut to 250 code points, which keeps its order; a body gives the copies of its scalar paths', () => {
    const long = `${'é'.repeat(249)}😀tail`;
    const cut = copyOf(long);
    assert.equal(Array.from(cut).length, 252);
    assert.ok(Buffer.byteLength(cut) <= 1024);
    assert.ok(cut.endsWith('😀'));
    // A text and a longer one that starts with it: the cut never puts the longer one first.
    assert.ok(copyOf(`${'a'.repeat(250)}b`) >= copyOf('a'.repeat(250)));
    assert.ok(copyOf('a'.repeat(300)) < copyOf(`${'a'.repeat(249)}b`));
    assert.deepEqual(
      dynamoIndexKey.copies(
        { status: 'open', total: 5, owner: { id: 'u1', tags: ['x'] }, gone: null, flag: false },
        [
          'status',
          'total',
          'owner.id',
          'owner.tags',
          'owner',
          'gone',
          'none',
          'status.deep',
          'flag',
        ],
      ),
      {
        'ix.status': 's:open',
        'ix.total': copyOf(5),
        'ix.owner.id': 's:u1',
        'ix.flag': 'b:0',
      },
    );
    assert.equal(dynamoIndexKey.pathOf('ix.owner.id'), 'owner.id');
    assert.equal(dynamoIndexKey.pathOf('pk'), undefined);
    assert.equal(dynamoIndexKey.isIndexable('a'.repeat(252)), true);
    assert.equal(dynamoIndexKey.isIndexable('a'.repeat(253)), false);
  });
});

describe('index planner', () => {
  const byStatus: DynamoIndex = { name: 'ix_status', hash: 'status' };
  const byStatusTotal: DynamoIndex = { name: 'ix_status_total', hash: 'status', range: 'total' };
  const byStatusName: DynamoIndex = { name: 'ix_status_name', hash: 'status', range: 'name' };
  const open = { path: 'status', op: 'eq', values: ['open'] } as const;

  test('[document-t278] an index fits only with an equality on its partition key at the top level', () => {
    const indexes = [byStatus];
    assert.deepEqual(dynamoIndexPlanner.plan([open], indexes), {
      index: 'ix_status',
      hash: { attribute: 'ix.status', value: 's:open' },
    });
    assert.equal(
      dynamoIndexPlanner.plan([{ path: 'done', op: 'true' }], [{ name: 'ix_done', hash: 'done' }])
        ?.hash.value,
      'b:1',
    );
    const unfit = [
      [],
      [{ path: 'status', op: 'gt', values: ['a'] }],
      [{ path: 'status', op: 'in', values: ['open'] }],
      [{ path: 'status', op: 'not-eq', values: ['open'] }],
      [{ path: 'status', op: 'undefined' }],
      [{ path: 'other', op: 'eq', values: ['open'] }],
      [{ or: [[open], [{ path: 'status', op: 'eq', values: ['paid'] }]] }],
      [{ any: 'lines', where: [open] }],
    ] as const;
    for (const where of unfit) {
      assert.equal(dynamoIndexPlanner.plan(where, indexes), undefined, JSON.stringify(where));
    }
    // A second field that no condition narrows: a document without it is not in the index.
    for (const where of [
      [open],
      [open, { path: 'total', op: 'undefined' }],
      [open, { path: 'total', op: 'not-eq', values: [5] }],
    ] as const) {
      assert.equal(dynamoIndexPlanner.plan(where, [byStatusTotal]), undefined);
    }
  });

  test('[document-t279] the sort key takes an equality, a range or a prefix; the index that narrows most wins, then the name', () => {
    const five = dynamoIndexKey.encode(5) ?? '';
    const nine = dynamoIndexKey.encode(9) ?? '';
    const [firstNumber, endNumber] = dynamoIndexKey.rangeOf('n');
    const rangeOf = (...conditions: { path: string; op: string; values?: unknown[] }[]): unknown =>
      dynamoIndexPlanner.plan([open, ...conditions] as never, [byStatusTotal, byStatusName])?.range;
    const total = (
      op: string,
      ...values: unknown[]
    ): { path: string; op: string; values: unknown[] } => ({
      path: 'total',
      op,
      values,
    });
    assert.deepEqual(rangeOf(total('eq', 5)), { attribute: 'ix.total', op: 'eq', values: [five] });
    assert.deepEqual(rangeOf(total('gt', 5)), {
      attribute: 'ix.total',
      op: 'between',
      values: [five, endNumber],
    });
    assert.deepEqual(rangeOf(total('lte', 9)), {
      attribute: 'ix.total',
      op: 'between',
      values: [firstNumber, nine],
    });
    assert.deepEqual(rangeOf(total('gte', 5), total('lt', 9)), {
      attribute: 'ix.total',
      op: 'between',
      values: [five, nine],
    });
    assert.deepEqual(rangeOf(total('between', 5, 9)), {
      attribute: 'ix.total',
      op: 'between',
      values: [five, nine],
    });
    assert.deepEqual(rangeOf({ path: 'name', op: 'starts', values: ['ab'] }), {
      attribute: 'ix.name',
      op: 'begins',
      values: ['s:ab'],
    });
    // Bounds of two types, and operators a key cannot take, narrow nothing.
    assert.equal(rangeOf(total('gt', 5), total('lt', 'x')), undefined);
    assert.equal(rangeOf(total('not-eq', 5)), undefined);
    assert.equal(rangeOf({ path: 'name', op: 'contains', values: ['ab'] }), undefined);

    const all = [byStatusTotal, byStatus, byStatusName];
    const nameOf = (...conditions: unknown[]): string | undefined =>
      dynamoIndexPlanner.plan([open, ...conditions] as never, all)?.index;
    // The partition key alone: the first name.
    assert.equal(nameOf(), 'ix_status');
    // A range on one sort key beats no sort key.
    assert.equal(nameOf(total('gt', 5)), 'ix_status_total');
    // An equality on a sort key beats a range on another.
    assert.equal(
      nameOf(total('gt', 5), { path: 'name', op: 'eq', values: ['ab'] }),
      'ix_status_name',
    );
    // Two equalities: the first name, whatever the order of the indexes or the conditions.
    assert.equal(
      nameOf(total('eq', 5), { path: 'name', op: 'eq', values: ['ab'] }),
      'ix_status_name',
    );
    assert.equal(
      dynamoIndexPlanner.plan(
        [{ path: 'name', op: 'eq', values: ['ab'] }, total('eq', 5), open] as never,
        [...all].reverse(),
      )?.index,
      'ix_status_name',
    );
  });
});

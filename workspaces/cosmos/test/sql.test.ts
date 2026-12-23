import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { DeveloperError } from '@leyyo/core';
import { idOf, itemIdOf } from '../src/cosmos.ts';
import { CosmosSql } from '../src/sql.ts';

// The SQL is checked as text: these tests need no server (the Cosmos DB emulator is too heavy for
// every run). The shared suite checks what it does, against a real account.

describe('conditions as Cosmos DB SQL', () => {
  test('[document-t117] paths use brackets and never step into arrays; values are parameters', () => {
    const sql = new CosmosSql();
    assert.equal(sql.where([{ path: 'o.k', op: 'eq', values: [1] }]), '(c["v"]["o"]["k"] = @p0)');
    testMatch.same(sql.parameters, [{ name: '@p0', value: 1 }]);
    assert.equal(new CosmosSql().where([]), 'true');
  });

  test('[document-t118] not-eq and not-in are true across types and false for missing and null', () => {
    const sql = new CosmosSql();
    assert.equal(
      sql.condition({ path: 'n', op: 'not-eq', values: [2] }),
      'IS_DEFINED(c["v"]["n"]) AND NOT IS_NULL(c["v"]["n"]) AND ((c["v"]["n"] != @p0) ?? true)',
    );
    assert.equal(
      sql.condition({ path: 'n', op: 'not-in', values: [1, 2] }),
      'IS_DEFINED(c["v"]["n"]) AND NOT IS_NULL(c["v"]["n"]) AND ((NOT (c["v"]["n"] IN (@p1, @p2))) ?? true)',
    );
  });

  test('[document-t119] comparisons and string operators check the type first', () => {
    const sql = new CosmosSql();
    assert.equal(
      sql.condition({ path: 'n', op: 'gt', values: [1] }),
      'IS_NUMBER(c["v"]["n"]) AND c["v"]["n"] > @p0',
    );
    assert.equal(
      sql.condition({ path: 's', op: 'not-between', values: ['a', 'c'] }),
      'IS_STRING(c["v"]["s"]) AND NOT (c["v"]["s"] BETWEEN @p1 AND @p2)',
    );
    assert.equal(
      sql.condition({ path: 's', op: 'ends', values: ['x'] }),
      'IS_STRING(c["v"]["s"]) AND ENDSWITH(c["v"]["s"], @p3, false)',
    );
    assert.equal(
      sql.condition({ path: 's', op: 'matches', values: ['a*'] }),
      'IS_STRING(c["v"]["s"]) AND RegexMatch(c["v"]["s"], @p4)',
    );
    testMatch.same(sql.parameters.at(-1), {
      name: '@p4',
      value: '^a(?>[^\n\r\u2028\u2029]*)(?![\\s\\S])',
    });
  });

  test('[document-t120] lists, objects, null and missing', () => {
    const sql = new CosmosSql();
    assert.equal(
      sql.condition({ path: 'tags', op: 'intersects', values: ['x', 'y'] }),
      'IS_ARRAY(c["v"]["tags"]) AND (ARRAY_CONTAINS(c["v"]["tags"], @p0) OR ARRAY_CONTAINS(c["v"]["tags"], @p1))',
    );
    assert.equal(
      sql.condition({ path: 'o', op: 'exists', values: ['k', 'k'] }),
      'IS_OBJECT(c["v"]["o"]) AND IS_DEFINED(c["v"]["o"][@p2])',
    );
    assert.equal(sql.condition({ path: 'z', op: 'null' }), 'IS_NULL(c["v"]["z"])');
    assert.equal(sql.condition({ path: 'z', op: 'undefined' }), 'NOT IS_DEFINED(c["v"]["z"])');
  });

  test('[document-t121] any is an EXISTS over the elements, nested with variables of their own', () => {
    const sql = new CosmosSql();
    assert.equal(
      sql.where([
        {
          any: 'lines',
          where: [
            { path: 'sku', op: 'eq', values: ['b'] },
            { any: 'parts', where: [{ path: 'id', op: 'eq', values: ['p1'] }] },
          ],
        },
      ]),
      '(EXISTS(SELECT VALUE e0 FROM e0 IN c["v"]["lines"] WHERE IS_OBJECT(e0) AND (e0["sku"] = @p0) AND ' +
        '(EXISTS(SELECT VALUE e1 FROM e1 IN e0["parts"] WHERE IS_OBJECT(e1) AND (e1["id"] = @p1)))))',
    );
  });

  test('[document-t122] or joins its branches, each an AND list', () => {
    assert.equal(
      new CosmosSql().where([
        {
          or: [
            [
              { path: 'a', op: 'eq', values: [1] },
              { path: 'b', op: 'eq', values: [2] },
            ],
            [{ path: 'c', op: 'eq', values: [3] }],
          ],
        },
      ]),
      '(((c["v"]["a"] = @p0) AND (c["v"]["b"] = @p1)) OR ((c["v"]["c"] = @p2)))',
    );
  });
});

describe('keys as item ids', () => {
  test('[document-t123] a key Cosmos DB takes is the id itself; any other is hashed', () => {
    assert.equal(idOf('order:1'), 'order:1');
    for (const key of ['a/b', 'a\\b', 'a?b', 'a#b', '~x', ' x', 'x ', 'k'.repeat(256)]) {
      assert.match(idOf(key), /^~[0-9a-f]{64}$/);
    }
    assert.notEqual(idOf('a/b'), idOf('a/c'));
    assert.equal(idOf('k'.repeat(255)), 'k'.repeat(255));
  });

  test('[document-t124] the id in the shared container carries the collection', () => {
    assert.equal(itemIdOf('orders', 'o1'), 'orders:o1');
    assert.notEqual(itemIdOf('orders', 'o1'), itemIdOf('lines', 'o1'));
    assert.match(itemIdOf('orders', 'a/b'), /^~[0-9a-f]{64}$/);
  });
});

describe('sorts', () => {
  test('[document-t125] the key is the last sort key; a sort by paths needs the composite index of them and the key', () => {
    const sql = new CosmosSql();
    assert.equal(sql.orderBy(undefined), 'ORDER BY c.k ASC');
    assert.equal(
      sql.orderBy([{ path: 'o.n', direction: 'desc' }]),
      'ORDER BY c["v"]["o"]["n"] DESC, c.k DESC',
    );
    // The key runs with the last path: descending is the reverse of the ascending index, which
    // Cosmos DB reads backward, so one composite index serves both directions.
    assert.equal(
      sql.orderBy([{ path: 'o.n', direction: 'asc' }]),
      'ORDER BY c["v"]["o"]["n"] ASC, c.k ASC',
    );
    assert.equal(
      sql.orderBy([
        { path: 'a', direction: 'desc' },
        { path: 'b', direction: 'asc' },
      ]),
      'ORDER BY c["v"]["a"] DESC, c["v"]["b"] ASC, c.k ASC',
    );
    testMatch.same(sql.compositeIndex([{ path: 'o.first_name', direction: 'desc' }]), [
      { path: '/v/o/first_name', order: 'descending' },
      { path: '/k', order: 'descending' },
    ]);
    testMatch.same(sql.compositeIndex([{ path: 'o.first_name', direction: 'asc' }]), [
      { path: '/v/o/first_name', order: 'ascending' },
      { path: '/k', order: 'ascending' },
    ]);
  });

  test('[document-t329] a keyset page is written in the order of the sort: the place by the types Cosmos DB sorts, then the key; a list or an object is left to the base', () => {
    const place = (direction: 'asc' | 'desc', value: unknown): [string, unknown[]] => {
      const sql = new CosmosSql();
      const text = sql.after([{ path: 'o.n', direction }], { values: [value], key: 'k1' });
      return [text, sql.parameters.map((p) => p.value)];
    };
    const x = 'c["v"]["o"]["n"]';
    // Ascending: the larger values of the type, the types that sort after it, then the ties.
    testMatch.same(place('asc', 5), [
      `((${x} > @p0 OR IS_STRING(${x}) OR IS_ARRAY(${x}) OR IS_OBJECT(${x}))) OR ((${x} = @p0) AND (c.k > @p1))`,
      [5, 'k1'],
    ]);
    // Descending: the smaller values, the types before it, and the items without the property.
    testMatch.same(place('desc', 'm'), [
      `((${x} < @p0 OR IS_NULL(${x}) OR IS_BOOL(${x}) OR IS_NUMBER(${x}) OR NOT IS_DEFINED(${x}))) OR ((${x} = @p0) AND (c.k < @p1))`,
      ['m', 'k1'],
    ]);
    // Null and a missing property are places of their own, the first two.
    assert.equal(
      place('asc', null)[0],
      `((IS_BOOL(${x}) OR IS_NUMBER(${x}) OR IS_STRING(${x}) OR IS_ARRAY(${x}) OR IS_OBJECT(${x}))) OR ((IS_NULL(${x})) AND (c.k > @p0))`,
    );
    assert.equal(
      place('desc', null)[0],
      `((NOT IS_DEFINED(${x}))) OR ((IS_NULL(${x})) AND (c.k < @p0))`,
    );
    assert.equal(
      place('asc', undefined)[0],
      `((IS_NULL(${x}) OR IS_BOOL(${x}) OR IS_NUMBER(${x}) OR IS_STRING(${x}) OR IS_ARRAY(${x}) OR IS_OBJECT(${x}))) OR ((NOT IS_DEFINED(${x})) AND (c.k > @p0))`,
    );
    // Descending, nothing sorts after a missing property but its ties.
    assert.equal(place('desc', undefined)[0], `((NOT IS_DEFINED(${x})) AND (c.k < @p0))`);
    assert.equal(
      place('asc', true)[0],
      `((${x} > @p0 OR IS_NUMBER(${x}) OR IS_STRING(${x}) OR IS_ARRAY(${x}) OR IS_OBJECT(${x}))) OR ((${x} = @p0) AND (c.k > @p1))`,
    );
    const sql = new CosmosSql();
    assert.equal(sql.isSeekable({ values: [1, 'a', null, undefined, false], key: 'k' }), true);
    assert.equal(sql.isSeekable({ values: [[1]], key: 'k' }), false);
    assert.equal(sql.isSeekable({ values: [{ a: 1 }], key: 'k' }), false);
  });

  test('[document-t126] a sort no composite index serves is a developer error that names the index', () => {
    const sql = new CosmosSql();
    const orderBy = [{ path: 'n', direction: 'asc' }] as const;
    const target = { collection: 'orders', container: 'documents' };
    const refused = Object.assign(
      new Error(
        'The order by query does not have a corresponding composite index that it can be served from.',
      ),
      { code: 400 },
    );
    const error = sql.indexError(refused, orderBy, target);
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.document.cosmos.missing-composite-index');
    testMatch.same(error.params['index'], [
      { path: '/v/n', order: 'ascending' },
      { path: '/k', order: 'ascending' },
    ]);
    assert.ok(String(error.params['fix']).includes('"path":"/v/n"'));
    assert.equal(
      sql.indexError(Object.assign(new Error('Syntax error'), { code: 400 }), orderBy, target),
      undefined,
    );
    assert.equal(sql.indexError(refused, [], target), undefined);
  });
});

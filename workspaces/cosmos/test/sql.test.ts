import { describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import { idOf, itemIdOf } from '../src/cosmos.ts';
import { CosmosSql } from '../src/sql.ts';

// The SQL is checked as text: these tests need no server (the Cosmos DB emulator is too heavy for
// every run). The shared suite checks what it does, against a real account.

describe('[4.1] conditions as Cosmos DB SQL', () => {
  it('[4.1.1] paths use brackets and never step into arrays; values are parameters', () => {
    const sql = new CosmosSql();
    expect(sql.where([{ path: 'o.k', op: 'eq', values: [1] }])).toBe('(c["v"]["o"]["k"] = @p0)');
    expect(sql.parameters).toEqual([{ name: '@p0', value: 1 }]);
    expect(new CosmosSql().where([])).toBe('true');
  });

  it('[4.1.2] not-eq and not-in are true across types and false for missing and null', () => {
    const sql = new CosmosSql();
    expect(sql.condition({ path: 'n', op: 'not-eq', values: [2] })).toBe(
      'IS_DEFINED(c["v"]["n"]) AND NOT IS_NULL(c["v"]["n"]) AND ((c["v"]["n"] != @p0) ?? true)',
    );
    expect(sql.condition({ path: 'n', op: 'not-in', values: [1, 2] })).toBe(
      'IS_DEFINED(c["v"]["n"]) AND NOT IS_NULL(c["v"]["n"]) AND ((NOT (c["v"]["n"] IN (@p1, @p2))) ?? true)',
    );
  });

  it('[4.1.3] comparisons and string operators check the type first', () => {
    const sql = new CosmosSql();
    expect(sql.condition({ path: 'n', op: 'gt', values: [1] })).toBe(
      'IS_NUMBER(c["v"]["n"]) AND c["v"]["n"] > @p0',
    );
    expect(sql.condition({ path: 's', op: 'not-between', values: ['a', 'c'] })).toBe(
      'IS_STRING(c["v"]["s"]) AND NOT (c["v"]["s"] BETWEEN @p1 AND @p2)',
    );
    expect(sql.condition({ path: 's', op: 'ends', values: ['x'] })).toBe(
      'IS_STRING(c["v"]["s"]) AND ENDSWITH(c["v"]["s"], @p3, false)',
    );
    expect(sql.condition({ path: 's', op: 'matches', values: ['a*'] })).toBe(
      'IS_STRING(c["v"]["s"]) AND RegexMatch(c["v"]["s"], @p4)',
    );
    expect(sql.parameters.at(-1)).toEqual({
      name: '@p4',
      value: '^a(?>[^\n\r\u2028\u2029]*)(?![\\s\\S])',
    });
  });

  it('[4.1.4] lists, objects, null and missing', () => {
    const sql = new CosmosSql();
    expect(sql.condition({ path: 'tags', op: 'intersects', values: ['x', 'y'] })).toBe(
      'IS_ARRAY(c["v"]["tags"]) AND (ARRAY_CONTAINS(c["v"]["tags"], @p0) OR ARRAY_CONTAINS(c["v"]["tags"], @p1))',
    );
    expect(sql.condition({ path: 'o', op: 'exists', values: ['k', 'k'] })).toBe(
      'IS_OBJECT(c["v"]["o"]) AND IS_DEFINED(c["v"]["o"][@p2])',
    );
    expect(sql.condition({ path: 'z', op: 'null' })).toBe('IS_NULL(c["v"]["z"])');
    expect(sql.condition({ path: 'z', op: 'undefined' })).toBe('NOT IS_DEFINED(c["v"]["z"])');
  });

  it('[4.1.5] any is an EXISTS over the elements, nested with variables of their own', () => {
    const sql = new CosmosSql();
    expect(
      sql.where([
        {
          any: 'lines',
          where: [
            { path: 'sku', op: 'eq', values: ['b'] },
            { any: 'parts', where: [{ path: 'id', op: 'eq', values: ['p1'] }] },
          ],
        },
      ]),
    ).toBe(
      '(EXISTS(SELECT VALUE e0 FROM e0 IN c["v"]["lines"] WHERE IS_OBJECT(e0) AND (e0["sku"] = @p0) AND ' +
        '(EXISTS(SELECT VALUE e1 FROM e1 IN e0["parts"] WHERE IS_OBJECT(e1) AND (e1["id"] = @p1)))))',
    );
  });

  it('[4.1.6] or joins its branches, each an AND list', () => {
    expect(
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
    ).toBe('(((c["v"]["a"] = @p0) AND (c["v"]["b"] = @p1)) OR ((c["v"]["c"] = @p2)))');
  });
});

describe('[4.2] keys as item ids', () => {
  it('[4.2.1] a key Cosmos DB takes is the id itself; any other is hashed', () => {
    expect(idOf('order:1')).toBe('order:1');
    for (const key of ['a/b', 'a\\b', 'a?b', 'a#b', '~x', ' x', 'x ', 'k'.repeat(256)]) {
      expect(idOf(key)).toMatch(/^~[0-9a-f]{64}$/);
    }
    expect(idOf('a/b')).not.toBe(idOf('a/c'));
    expect(idOf('k'.repeat(255))).toBe('k'.repeat(255));
  });

  it('[4.2.2] the id in the shared container carries the collection', () => {
    expect(itemIdOf('orders', 'o1')).toBe('orders:o1');
    expect(itemIdOf('orders', 'o1')).not.toBe(itemIdOf('lines', 'o1'));
    expect(itemIdOf('orders', 'a/b')).toMatch(/^~[0-9a-f]{64}$/);
  });
});

describe('[4.3] sorts', () => {
  it('[4.3.1] the key is the last sort key; a sort by paths needs the composite index of them and the key', () => {
    const sql = new CosmosSql();
    expect(sql.orderBy(undefined)).toBe('ORDER BY c.k ASC');
    expect(sql.orderBy([{ path: 'o.n', direction: 'desc' }])).toBe(
      'ORDER BY c["v"]["o"]["n"] DESC, c.k ASC',
    );
    expect(sql.compositeIndex([{ path: 'o.first_name', direction: 'desc' }])).toEqual([
      { path: '/v/o/first_name', order: 'descending' },
      { path: '/k', order: 'ascending' },
    ]);
  });

  it('[4.3.2] a sort no composite index serves is a developer error that names the index', () => {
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
    expect(error).toBeInstanceOf(DeveloperError);
    expect(error?.code).toBe('leyyo.document.cosmos.missing-composite-index');
    expect(error?.params['index']).toEqual([
      { path: '/v/n', order: 'ascending' },
      { path: '/k', order: 'ascending' },
    ]);
    expect(String(error?.params['fix'])).toContain('"path":"/v/n"');
    expect(
      sql.indexError(Object.assign(new Error('Syntax error'), { code: 400 }), orderBy, target),
    ).toBe(undefined);
    expect(sql.indexError(refused, [], target)).toBeUndefined();
  });
});

import { describe, expect, it } from 'vitest';
import { CouchbaseSql } from '../src/sql.ts';

// The SQL++ of the list operators is checked as text; the shared suite checks what it returns and
// the server test that an array index serves it.

describe('[4.1] list operators as SQL++', () => {
  it('[4.1.1] intersects iterates the elements of the list, so an array index serves it', () => {
    const sql = new CouchbaseSql('d');
    expect(sql.condition({ path: 'acl.tokens', op: 'intersects', values: ['a', 'b'] })).toBe(
      'IS_ARRAY(d.`acl`.`tokens`) AND ANY v0 IN d.`acl`.`tokens` SATISFIES v0 IN $p0 END',
    );
    expect(sql.condition({ path: 'tags', op: 'not-intersects', values: ['a'] })).toBe(
      'IS_ARRAY(d.`tags`) AND NOT (ANY v1 IN d.`tags` SATISFIES v1 IN $p1 END)',
    );
    expect(sql.parameters).toEqual({ p0: ['a', 'b'], p1: ['a'] });
  });

  it('[4.1.2] includes adds the same ANY before its EVERY', () => {
    const sql = new CouchbaseSql('d');
    expect(sql.condition({ path: 'tags', op: 'includes', values: ['a', 'b'] })).toBe(
      'IS_ARRAY(d.`tags`) AND ANY v0 IN d.`tags` SATISFIES v0 IN $p0 END AND EVERY _v IN $p0 SATISFIES _v IN d.`tags` END',
    );
    expect(sql.condition({ path: 'tags', op: 'not-includes', values: ['a'] })).toBe(
      'IS_ARRAY(d.`tags`) AND NOT (ANY v1 IN d.`tags` SATISFIES v1 IN $p1 END AND EVERY _v IN $p1 SATISFIES _v IN d.`tags` END)',
    );
  });

  it('[4.1.3] inside an any part the element variables do not clash', () => {
    const sql = new CouchbaseSql('d');
    expect(
      sql.part({ any: 'lines', where: [{ path: 'tags', op: 'intersects', values: ['a'] }] }),
    ).toBe(
      'ANY v0 IN d.`lines` SATISFIES (IS_ARRAY(v0.`tags`) AND ANY v1 IN v0.`tags` SATISFIES v1 IN $p0 END) END',
    );
  });
});

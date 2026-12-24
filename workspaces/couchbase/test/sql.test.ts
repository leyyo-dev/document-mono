import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import type { DocumentIndex } from '@leyyo/document';
import { CouchbaseSql } from '../src/sql.ts';

// The SQL++ of the list operators is checked as text; the shared suite checks what it returns and
// the server test that an array index serves it.

describe('list operators as SQL++', () => {
  test('[document-t138] intersects iterates the elements of the list, so an array index serves it', () => {
    const sql = new CouchbaseSql('d');
    assert.equal(
      sql.condition({ path: 'acl.tokens', op: 'intersects', values: ['a', 'b'] }),
      'IS_ARRAY(d.`acl`.`tokens`) AND ANY v0 IN d.`acl`.`tokens` SATISFIES v0 IN $p0 END',
    );
    assert.equal(
      sql.condition({ path: 'tags', op: 'not-intersects', values: ['a'] }),
      'IS_ARRAY(d.`tags`) AND NOT (ANY v1 IN d.`tags` SATISFIES v1 IN $p1 END)',
    );
    testMatch.same(sql.parameters, { p0: ['a', 'b'], p1: ['a'] });
  });

  test('[document-t139] includes adds the same ANY before its EVERY', () => {
    const sql = new CouchbaseSql('d');
    assert.equal(
      sql.condition({ path: 'tags', op: 'includes', values: ['a', 'b'] }),
      'IS_ARRAY(d.`tags`) AND ANY v0 IN d.`tags` SATISFIES v0 IN $p0 END AND EVERY _v IN $p0 SATISFIES _v IN d.`tags` END',
    );
    assert.equal(
      sql.condition({ path: 'tags', op: 'not-includes', values: ['a'] }),
      'IS_ARRAY(d.`tags`) AND NOT (ANY v1 IN d.`tags` SATISFIES v1 IN $p1 END AND EVERY _v IN $p1 SATISFIES _v IN d.`tags` END)',
    );
  });

  test('[document-t140] inside an any part the element variables do not clash', () => {
    const sql = new CouchbaseSql('d');
    assert.equal(
      sql.part({ any: 'lines', where: [{ path: 'tags', op: 'intersects', values: ['a'] }] }),
      'ANY v0 IN d.`lines` SATISFIES (IS_ARRAY(v0.`tags`) AND ANY v1 IN v0.`tags` SATISFIES v1 IN $p0 END) END',
    );
  });

  test('[document-t246] exists and not-exists compile to TYPE and ARRAY_INTERSECT, never IS_OBJECT and EVERY', () => {
    const sql = new CouchbaseSql('d');
    const exists = sql.condition({ path: 'o', op: 'exists', values: ['k', 'j'] });
    const missing = sql.condition({ path: 'o', op: 'not-exists', values: ['k'] });
    assert.equal(
      exists,
      'TYPE(d.`o`) = "object" AND ARRAY_LENGTH(ARRAY_INTERSECT(OBJECT_NAMES(d.`o`), $p0)) = ARRAY_LENGTH($p0)',
    );
    assert.equal(
      missing,
      'TYPE(d.`o`) = "object" AND NOT (ARRAY_LENGTH(ARRAY_INTERSECT(OBJECT_NAMES(d.`o`), $p1)) = ARRAY_LENGTH($p1))',
    );
    // The form the planner of Couchbase 7.6 overflows its stack on.
    for (const text of [exists, missing]) {
      assert.doesNotMatch(text, /IS_OBJECT|EVERY/);
    }
    testMatch.same(sql.parameters, { p0: ['k', 'j'], p1: ['k'] });
  });
});

describe('keyset pages as SQL++', () => {
  test('[document-t335] a keyset page compares the id in the direction of the last order term', () => {
    const last = (orderBy: Parameters<CouchbaseSql['after']>[0]): string => {
      const sql = new CouchbaseSql('d');
      const text = sql.after(orderBy, { values: orderBy.map(() => 5), key: 'k1' });
      return text.slice(text.lastIndexOf('META'));
    };
    assert.match(last([{ path: 'g', direction: 'asc' }]), /^META\(d\)\.id > \$p\d+\)\)$/);
    assert.match(last([{ path: 'g', direction: 'desc' }]), /^META\(d\)\.id < \$p\d+\)\)$/);
    assert.match(
      last([
        { path: 'g', direction: 'desc' },
        { path: 'h', direction: 'asc' },
      ]),
      /^META\(d\)\.id > /,
    );
    assert.match(
      last([
        { path: 'g', direction: 'asc' },
        { path: 'h', direction: 'desc' },
      ]),
      /^META\(d\)\.id < /,
    );
  });
});

describe('indexes as SQL++', () => {
  test('[document-t338] an index ends with META().id when asked, before its WHERE; a list index is the array index alone', () => {
    const text = (index: DocumentIndex, endsWithKey: boolean): string =>
      new CouchbaseSql(undefined, true).createIndex('`b`.`s`.`c`', index, endsWithKey);
    assert.equal(
      text({ name: 'ix', fields: ['t', 'o.g'] }, true),
      'CREATE INDEX `ix` IF NOT EXISTS ON `b`.`s`.`c`(`t`, `o`.`g`, META().id)',
    );
    assert.equal(
      text({ name: 'ix', fields: ['g'], where: [{ path: 't', op: 'eq', values: ['a'] }] }, true),
      'CREATE INDEX `ix` IF NOT EXISTS ON `b`.`s`.`c`(`g`, META().id) WHERE (`t` = "a")',
    );
    assert.equal(
      text({ name: 'ix', fields: ['acl.tokens'], isList: true }, false),
      'CREATE INDEX `ix` IF NOT EXISTS ON `b`.`s`.`c`(DISTINCT ARRAY v FOR v IN `acl`.`tokens` END)',
    );
  });

  test('[document-t350] a descending index has every key DESC, the id too; its conditions stay', () => {
    const text = (index: DocumentIndex): string =>
      new CouchbaseSql(undefined, true).createIndex('`b`.`s`.`c`', index, true);
    assert.equal(
      text({ name: 'ix', fields: ['t', 'o.g'], isDescending: true }),
      'CREATE INDEX `ix` IF NOT EXISTS ON `b`.`s`.`c`(`t` DESC, `o`.`g` DESC, META().id DESC)',
    );
    assert.equal(
      text({
        name: 'ix',
        fields: ['g'],
        isDescending: true,
        where: [{ path: 't', op: 'eq', values: ['a'] }],
      }),
      'CREATE INDEX `ix` IF NOT EXISTS ON `b`.`s`.`c`(`g` DESC, META().id DESC) WHERE (`t` = "a")',
    );
  });
});

import { beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { DeveloperError } from '@leyyo/core';
import {
  BufferedTransaction,
  documents,
  DocumentExistsError,
  DocumentMissingError,
  type DocumentCollection,
  type DocumentRecord,
} from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

let col: DocumentCollection;
let tx: BufferedTransaction;

/** A record that must exist; the tests read only keys they wrote. */
const must = (record: DocumentRecord | undefined): DocumentRecord => {
  if (record === undefined) {
    throw new Error('the record is missing');
  }
  return record;
};

beforeEach(async () => {
  documents.$testReset();
  const store = DocumentMemory.create('buffered').configure({}).attach();
  await store.connect();
  col = store.collection('items');
  await col.insert('a', { v: 1 });
  await col.insert('b', { v: 2 });
  tx = new BufferedTransaction((c, k) => c.get(k));
});

describe('buffered transaction', () => {
  test('[document-t64] reads at once and writes nothing until the commit', async () => {
    const a = must(await tx.get(col, 'a'));
    await tx.insert(col, 'c', { v: 3 });
    await tx.replace(col, a, { v: 10 });
    assert.equal(await col.exists('c'), false);
    testMatch.same((await col.get('a'))?.value, { v: 1 });
    // A replace carries the CAS it read; an insert has none.
    testMatch.same(
      tx.writes.map((w) => [w.op, w.key, w.value, w.cas]),
      [
        ['replace', 'a', { v: 10 }, a.cas],
        ['insert', 'c', { v: 3 }, undefined],
      ],
    );
  });

  test('[document-t65] the work reads its own writes', async () => {
    await tx.insert(col, 'c', { v: 3 });
    const c = must(await tx.get(col, 'c'));
    testMatch.same(c.value, { v: 3 });
    await tx.remove(col, must(await tx.get(col, 'b')));
    assert.equal(await tx.get(col, 'b'), undefined);
    // Replacing its own insert keeps it an insert.
    await tx.replace(col, c, { v: 30 });
    testMatch.same(
      tx.writes.map((w) => [w.op, w.key, w.value]),
      [
        ['insert', 'c', { v: 30 }],
        ['remove', 'b', undefined],
      ],
    );
  });

  test('[document-t66] inserting a key known to exist fails at once', async () => {
    await tx.get(col, 'a');
    await assert.rejects(tx.insert(col, 'a', {}), DocumentExistsError);
    await tx.insert(col, 'c', {});
    await assert.rejects(tx.insert(col, 'c', {}), DocumentExistsError);
  });

  test('[document-t67] removed and inserted again is a replace; inserted and removed is nothing', async () => {
    const a = must(await tx.get(col, 'a'));
    await tx.remove(col, a);
    await assert.rejects(tx.remove(col, a), DocumentMissingError);
    await tx.insert(col, 'a', { v: 'again' });
    await tx.insert(col, 'c', {});
    await tx.remove(col, must(await tx.get(col, 'c')));
    testMatch.same(
      tx.writes.map((w) => [w.op, w.key]),
      [['replace', 'a']],
    );
  });

  test('[document-t68] lists what was only read, with what it found', async () => {
    const b = await tx.get(col, 'b');
    await tx.get(col, 'none');
    testMatch.same(
      tx.reads.map((r) => [r.key, r.isFound, r.cas === b?.cas]),
      [
        ['b', true, true],
        ['none', false, false],
      ],
    );
  });

  test('[document-t69] replaces and removes only records it read', async () => {
    const a = must(await col.get('a'));
    assert.throws(() => tx.replace(col, a, {}), DeveloperError);
    assert.throws(() => tx.remove(col, a), DeveloperError);
  });
});

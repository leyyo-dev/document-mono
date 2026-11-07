import { beforeEach, describe, expect, it } from 'vitest';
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

describe('[8.1] buffered transaction', () => {
  it('[8.1.1] reads at once and writes nothing until the commit', async () => {
    const a = must(await tx.get(col, 'a'));
    await tx.insert(col, 'c', { v: 3 });
    await tx.replace(col, a, { v: 10 });
    expect(await col.exists('c')).toBe(false);
    expect((await col.get('a'))?.value).toEqual({ v: 1 });
    // A replace carries the CAS it read; an insert has none.
    expect(tx.writes.map((w) => [w.op, w.key, w.value, w.cas])).toEqual([
      ['replace', 'a', { v: 10 }, a.cas],
      ['insert', 'c', { v: 3 }, undefined],
    ]);
  });

  it('[8.1.2] the work reads its own writes', async () => {
    await tx.insert(col, 'c', { v: 3 });
    const c = must(await tx.get(col, 'c'));
    expect(c.value).toEqual({ v: 3 });
    await tx.remove(col, must(await tx.get(col, 'b')));
    expect(await tx.get(col, 'b')).toBeUndefined();
    // Replacing its own insert keeps it an insert.
    await tx.replace(col, c, { v: 30 });
    expect(tx.writes.map((w) => [w.op, w.key, w.value])).toEqual([
      ['insert', 'c', { v: 30 }],
      ['remove', 'b', undefined],
    ]);
  });

  it('[8.1.3] inserting a key known to exist fails at once', async () => {
    await tx.get(col, 'a');
    await expect(tx.insert(col, 'a', {})).rejects.toThrow(DocumentExistsError);
    await tx.insert(col, 'c', {});
    await expect(tx.insert(col, 'c', {})).rejects.toThrow(DocumentExistsError);
  });

  it('[8.1.4] removed and inserted again is a replace; inserted and removed is nothing', async () => {
    const a = must(await tx.get(col, 'a'));
    await tx.remove(col, a);
    await expect(tx.remove(col, a)).rejects.toThrow(DocumentMissingError);
    await tx.insert(col, 'a', { v: 'again' });
    await tx.insert(col, 'c', {});
    await tx.remove(col, must(await tx.get(col, 'c')));
    expect(tx.writes.map((w) => [w.op, w.key])).toEqual([['replace', 'a']]);
  });

  it('[8.1.5] lists what was only read, with what it found', async () => {
    const b = await tx.get(col, 'b');
    await tx.get(col, 'none');
    expect(tx.reads.map((r) => [r.key, r.isFound, r.cas === b?.cas])).toEqual([
      ['b', true, true],
      ['none', false, false],
    ]);
  });

  it('[8.1.6] replaces and removes only records it read', async () => {
    const a = must(await col.get('a'));
    expect(() => tx.replace(col, a, {})).toThrow(DeveloperError);
    expect(() => tx.remove(col, a)).toThrow(DeveloperError);
  });
});

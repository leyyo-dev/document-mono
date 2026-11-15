import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { DocumentNotCounterError, documents, queryCheck } from '@leyyo/document';
import { DocumentMongodb, type MongoCollection } from '@leyyo/document-mongodb';

// What only the MongoDB store does; against the server of DOCUMENT_MONGODB_URL, skipped without it.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';

describe.skipIf(url === undefined)('[4.1] reserved fields', () => {
  let col: MongoCollection;
  let store: DocumentMongodb | undefined;

  beforeAll(async () => {
    store = DocumentMongodb.create('reserved')
      .configure({ url: url ?? '', database })
      .attach();
    await store.connect();
    col = store.collection(`reserved_${String(process.pid)}_${String(Date.now())}`);
    await col.insert('k1', { a: 1 });
  });

  afterAll(async () => {
    // The setup may have failed before the collection existed.
    if (store?.isConnected === true) {
      await col.native.drop().catch(() => undefined);
    }
    await store?.close();
    documents.$testReset();
  });

  it('[4.1.1] bodies and paths never name _id or _cas', async () => {
    await expect(col.insert('r1', { _id: 'x' })).rejects.toThrow(DeveloperError);
    await expect(col.upsert('r1', { _cas: 'x' })).rejects.toThrow(DeveloperError);
    await expect(col.patch('k1', { set: { '_cas.a': 1 } })).rejects.toThrow(DeveloperError);
    expect((await col.get('k1'))?.value).toEqual({ a: 1 });
  });

  it('[4.1.2] a document written by another program without _cas has no CAS', async () => {
    await col.native.insertOne({ _id: 'plain', a: 1 });
    const found = await col.get('plain');
    expect(found).toEqual({ key: 'plain', value: { a: 1 } });
    await col.replace('plain', { a: 2 });
    expect(typeof (await col.get('plain'))?.cas).toBe('string');
  });

  it('[4.1.3] increment refuses a document that is not a counter and leaves it as it is', async () => {
    await col.insert('doc', { a: 1 });
    await col.insert('valued', { value: 5, owner: 'u1' });
    await expect(col.increment('doc')).rejects.toThrow(DocumentNotCounterError);
    await expect(col.increment('valued')).rejects.toThrow(DocumentNotCounterError);
    expect((await col.get('doc'))?.value).toEqual({ a: 1 });
    expect((await col.get('valued'))?.value).toEqual({ value: 5, owner: 'u1' });
    expect(await col.increment('counter', { initial: 3 })).toBe(3);
    expect(await col.increment('counter', { delta: 2 })).toBe(5);
  });
});

describe.skipIf(url === undefined)('[4.2] matches patterns on the server', () => {
  let col: MongoCollection;
  let store: DocumentMongodb | undefined;
  const texts = [
    'abbc',
    'ab\nc',
    'abcd',
    'a\nc',
    'ab\nbc',
    'ab\rbc',
    'abc\n',
    'xabyab',
    'aaab',
    'xy\u2028z',
    '',
  ];

  beforeAll(async () => {
    store = DocumentMongodb.create('patterns')
      .configure({ url: url ?? '', database })
      .attach();
    await store.connect();
    col = store.collection(`patterns_${String(process.pid)}_${String(Date.now())}`);
    for (const [index, s] of texts.entries()) {
      await col.insert(`t${String(index)}`, { s });
    }
  });

  afterAll(async () => {
    if (store?.isConnected === true) {
      await col.native.drop().catch(() => undefined);
    }
    await store?.close();
    documents.$testReset();
  });

  it('[4.2.1] the server finds what the matcher finds', async () => {
    const patterns = ['a*c', 'a?c', 'a*\n*c', '*', '?', 'abc', '*ab*ab*', '*aab', 'x*z', 'a**b*'];
    for (const pattern of patterns) {
      const found = await col.find({ where: [{ path: 's', op: 'matches', values: [pattern] }] });
      const checked = queryCheck.pattern({ op: 'matches', values: [pattern] });
      expect(found.map((r) => r.value['s']).sort(), JSON.stringify(pattern)).toEqual(
        texts.filter((t) => checked.test(t)).sort(),
      );
    }
  });

  it('[4.2.2] a pattern that keeps a backtracking engine busy ends at once', async () => {
    // With `b` in the text, PCRE cannot skip the search: the old `^.*a.*a...b$` hit its match limit.
    await col.insert('long', { s: `${'a'.repeat(3000)}bX` });
    const started = performance.now();
    const found = await col.find({
      where: [{ path: 's', op: 'matches', values: ['*a*a*a*a*a*a*a*a*b'] }],
    });
    expect(found).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

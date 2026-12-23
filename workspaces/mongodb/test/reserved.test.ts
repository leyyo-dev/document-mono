import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { DocumentNotCounterError, documents, queryCheck } from '@leyyo/document';
import { DocumentMongodb, type MongoCollection } from '@leyyo/document-mongodb';
import { vitestKit } from '@leyyo/test/vitest';

// What only the MongoDB store does; against the server of DOCUMENT_MONGODB_URL, skipped without it.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';

describe.skipIf(url === undefined)('reserved fields', () => {
  vitestKit.useRealRun({
    package: '@leyyo/document-mongodb',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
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

  test('[document-t187] bodies and paths never name _id or _cas', async () => {
    await assert.rejects(col.insert('r1', { _id: 'x' }), DeveloperError);
    await assert.rejects(col.upsert('r1', { _cas: 'x' }), DeveloperError);
    await assert.rejects(col.patch('k1', { set: { '_cas.a': 1 } }), DeveloperError);
    testMatch.same((await col.get('k1'))?.value, { a: 1 });
  });

  test('[document-t188] a document written by another program without _cas has no CAS', async () => {
    await col.native.insertOne({ _id: 'plain', a: 1 });
    const found = await col.get('plain');
    testMatch.same(found, { key: 'plain', value: { a: 1 } });
    await col.replace('plain', { a: 2 });
    assert.equal(typeof (await col.get('plain'))?.cas, 'string');
  });

  test('[document-t189] increment refuses a document that is not a counter and leaves it as it is', async () => {
    await col.insert('doc', { a: 1 });
    await col.insert('valued', { value: 5, owner: 'u1' });
    await assert.rejects(col.increment('doc'), DocumentNotCounterError);
    await assert.rejects(col.increment('valued'), DocumentNotCounterError);
    testMatch.same((await col.get('doc'))?.value, { a: 1 });
    testMatch.same((await col.get('valued'))?.value, { value: 5, owner: 'u1' });
    assert.equal(await col.increment('counter', { initial: 3 }), 3);
    assert.equal(await col.increment('counter', { delta: 2 }), 5);
  });
});

describe.skipIf(url === undefined)('matches patterns on the server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/document-mongodb',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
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

  test('[document-t190] the server finds what the matcher finds', async () => {
    const patterns = ['a*c', 'a?c', 'a*\n*c', '*', '?', 'abc', '*ab*ab*', '*aab', 'x*z', 'a**b*'];
    for (const pattern of patterns) {
      const found = await col.find({ where: [{ path: 's', op: 'matches', values: [pattern] }] });
      const checked = queryCheck.pattern({ op: 'matches', values: [pattern] });
      testMatch.same(
        found.map((r) => r.value['s']).sort(),
        texts.filter((t) => checked.test(t)).sort(),
        JSON.stringify(pattern),
      );
    }
  });

  test('[document-t191] a pattern that keeps a backtracking engine busy ends at once', async () => {
    // With `b` in the text, PCRE cannot skip the search: the old `^.*a.*a...b$` hit its match limit.
    await col.insert('long', { s: `${'a'.repeat(3000)}bX` });
    const started = performance.now();
    const found = await col.find({
      where: [{ path: 's', op: 'matches', values: ['*a*a*a*a*a*a*a*a*b'] }],
    });
    testMatch.same(found, []);
    assert.ok(performance.now() - started < 2000);
  });
});

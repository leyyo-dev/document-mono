import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import { documents } from '@leyyo/document';
import { DocumentMongodb, type MongoCollection } from '@leyyo/document-mongodb';

// What only the MongoDB store does; against the server of DOCUMENT_MONGODB_URL, skipped without it.
const env = process.env;
const url = env['DOCUMENT_MONGODB_URL'];
const database = env['DOCUMENT_MONGODB_DATABASE'] ?? 'leyyo_test';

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
});

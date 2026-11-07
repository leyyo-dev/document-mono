import { afterEach, describe, expect, it } from 'vitest';
import { config, DeveloperError } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { mongodb, MongoStore } from '@leyyo/document-mongodb';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = MongoStore.create('early').attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting without a URL or database is a developer error', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const store = MongoStore.create('no-url').attach();
    const error = await store.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((error as DeveloperError).code).toBe('leyyo.document.mongodb.missing-options');
    expect((error as DeveloperError).params['missing']).toEqual(['url', 'database']);
  });

  it('[3.1.3] re-exports the driver and reports its capabilities', () => {
    expect(typeof mongodb.MongoClient).toBe('function');
    expect(MongoStore.create('caps').attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.4] an unreachable server is DocumentUnavailableError', async () => {
    const store = MongoStore.create('down')
      .mongo({
        url: 'mongodb://127.0.0.1:1/?directConnection=true',
        database: 'x',
        serverSelectionTimeoutMS: 200,
      })
      .attach();
    await expect(store.connect()).rejects.toThrow(DocumentUnavailableError);
    expect(store.isConnected).toBe(false);
  });
});

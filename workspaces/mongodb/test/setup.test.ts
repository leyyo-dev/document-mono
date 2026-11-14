import { afterEach, describe, expect, it } from 'vitest';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import {
  DOCUMENT_MONGODB_CONFIG,
  DocumentMongodb,
  DocumentMongodbConfig,
  mongodb,
} from '@leyyo/document-mongodb';

/** Options that are never used to connect. */
const OPTIONS = { url: 'mongodb://127.0.0.1:1', database: 'x' };

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentMongodb.create('early').configure(OPTIONS).attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting with its config but without a URL or database is a config error', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const store = DocumentMongodb.create().configure(DOCUMENT_MONGODB_CONFIG).attach();
    await expect(store.connect()).rejects.toThrow(ConfigLoadError);
  });

  it('[3.1.3] re-exports the driver and reports its capabilities', () => {
    expect(typeof mongodb.MongoClient).toBe('function');
    expect(DocumentMongodb.create('caps').configure(OPTIONS).attach().capabilities).toEqual({
      hasUniqueIndexes: true,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.4] an unreachable server is DocumentUnavailableError', async () => {
    const store = DocumentMongodb.create('down')
      .configure({ url: 'mongodb://127.0.0.1:1/?directConnection=true', database: 'x' })
      .native({ serverSelectionTimeoutMS: 200 })
      .attach();
    await expect(store.connect()).rejects.toThrow(DocumentUnavailableError);
    expect(store.isConnected).toBe(false);
  });

  it('[3.1.5] a URL the driver cannot read is a DeveloperError, never retried as unavailable', async () => {
    const store = DocumentMongodb.create('wrong')
      .configure({ url: 'nonsense://127.0.0.1', database: 'x' })
      .attach();
    const error = await store.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DeveloperError);
    expect(error).not.toBeInstanceOf(DocumentUnavailableError);
    expect((error as DeveloperError).code).toBe('leyyo.document.mongodb.bad-settings');
    expect(store.isConnected).toBe(false);
  });

  it('[3.1.6] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentMongodbConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['url', 'database', 'username', 'password']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('scanLimit')).toBe(false);
  });
});

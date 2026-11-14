import { afterEach, describe, expect, it } from 'vitest';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import {
  couchbase,
  DOCUMENT_COUCHBASE_CONFIG,
  DocumentCouchbase,
  DocumentCouchbaseConfig,
} from '@leyyo/document-couchbase';

/** Options that are never used to connect. */
const OPTIONS = { url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' };

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the cluster does not exist before connecting', async () => {
    const store = DocumentCouchbase.create('early').configure(OPTIONS).attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting with its config but without a URL or bucket is a config error', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const store = DocumentCouchbase.create().configure(DOCUMENT_COUCHBASE_CONFIG).attach();
    await expect(store.connect()).rejects.toThrow(ConfigLoadError);
  });

  it('[3.1.3] re-exports the SDK and reports its capabilities', () => {
    expect(typeof couchbase.connect).toBe('function');
    expect(DocumentCouchbase.create('caps').configure(OPTIONS).attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.4] a connection string the SDK cannot read is a DeveloperError, never retried as unavailable', async () => {
    const store = DocumentCouchbase.create('wrong')
      .configure({ url: 'couchbase://', bucket: 'b', username: 'u', password: 'p' })
      .attach();
    const error = await store.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DeveloperError);
    expect(error).not.toBeInstanceOf(DocumentUnavailableError);
    expect((error as DeveloperError).code).toBe('leyyo.document.couchbase.bad-settings');
    expect(store.isConnected).toBe(false);
  });

  it('[3.1.5] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentCouchbaseConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['url', 'username', 'password', 'bucket', 'scope']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('scanLimit')).toBe(false);
  });
});

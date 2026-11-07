import { afterEach, describe, expect, it } from 'vitest';
import { config, ConfigLoadError, DeveloperError } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { couchbase, DOCUMENT_COUCHBASE_CONFIG, DocumentCouchbase } from '@leyyo/document-couchbase';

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
});

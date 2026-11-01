import { afterEach, describe, expect, it } from 'vitest';
import { config, DeveloperError } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { couchbase, CouchbaseStore } from '@leyyo/document-couchbase';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the cluster does not exist before connecting', async () => {
    const store = CouchbaseStore.create('early').attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting without a URL or bucket is a developer error', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const store = CouchbaseStore.create('no-url').attach();
    const error = await store.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((error as DeveloperError).code).toBe('leyyo.document.couchbase.missing-options');
    expect((error as DeveloperError).params['missing']).toEqual(['url', 'bucket']);
  });

  it('[3.1.3] re-exports the SDK and reports its capabilities', () => {
    expect(typeof couchbase.connect).toBe('function');
    expect(CouchbaseStore.create('caps').attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });
});

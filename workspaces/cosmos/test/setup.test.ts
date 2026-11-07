import { afterEach, describe, expect, it } from 'vitest';
import { config, DeveloperError } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { cosmos, CosmosStore } from '@leyyo/document-cosmos';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = CosmosStore.create('early').attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting without an endpoint or database is a developer error', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const store = CosmosStore.create('no-endpoint').attach();
    const error = await store.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((error as DeveloperError).code).toBe('leyyo.document.cosmos.missing-options');
    expect((error as DeveloperError).params['missing']).toEqual(['endpoint', 'database']);
  });

  it('[3.1.3] re-exports the SDK; transactions and no unique indexes', () => {
    expect(typeof cosmos.CosmosClient).toBe('function');
    const store = CosmosStore.create('caps').attach();
    expect(store.capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.4] a partitioner that gives no value is a developer error', () => {
    const store = CosmosStore.create('bad-partition')
      .partitioner(() => '')
      .attach();
    expect(() => store.partitionOf('items', 'k')).toThrow(DeveloperError);
    const fixed = CosmosStore.create('fixed-partition').attach();
    expect(fixed.partitionOf('items', 'k')).toBe('_');
  });
});

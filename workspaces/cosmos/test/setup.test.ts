import { afterEach, describe, expect, it } from 'vitest';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import {
  cosmos,
  DOCUMENT_COSMOS_CONFIG,
  DocumentCosmos,
  DocumentCosmosConfig,
} from '@leyyo/document-cosmos';

/** Options that are never used to connect. */
const OPTIONS = { endpoint: 'http://127.0.0.1:1', database: 'x' };

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentCosmos.create('early').configure(OPTIONS).attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting with its config but without an endpoint or database is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentCosmos.create().configure(DOCUMENT_COSMOS_CONFIG).attach();
    await expect(store.connect()).rejects.toThrow(ConfigLoadError);
  });

  it('[3.1.3] re-exports the SDK; transactions and no unique indexes', () => {
    expect(typeof cosmos.CosmosClient).toBe('function');
    const store = DocumentCosmos.create('caps').configure(OPTIONS).attach();
    expect(store.capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.4] a partitioner that gives no value is a developer error', () => {
    const store = DocumentCosmos.create('bad-partition')
      .configure(OPTIONS)
      .native({ partitioner: () => '' })
      .attach();
    expect(() => store.partitionOf('items', 'k')).toThrow(DeveloperError);
    const fixed = DocumentCosmos.create('fixed-partition').configure(OPTIONS).attach();
    expect(fixed.partitionOf('items', 'k')).toBe('_');
  });

  it('[3.1.5] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentCosmosConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['endpoint', 'key', 'database', 'container']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('scanLimit')).toBe(false);
  });
});

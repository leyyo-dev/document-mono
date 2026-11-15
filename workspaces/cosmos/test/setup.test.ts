import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import {
  cosmos,
  DOCUMENT_COSMOS_CONFIG,
  DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS,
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
  test('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentCosmos.create('early').configure(OPTIONS).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[3.1.2] connecting with its config but without an endpoint or database is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentCosmos.create().configure(DOCUMENT_COSMOS_CONFIG).attach();
    await assert.rejects(store.connect(), ConfigLoadError);
  });

  test('[3.1.3] re-exports the SDK; transactions and no unique indexes', () => {
    assert.equal(typeof cosmos.CosmosClient, 'function');
    const store = DocumentCosmos.create('caps').configure(OPTIONS).attach();
    testMatch.same(store.capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[3.1.4] a partitioner that gives no value is a developer error', () => {
    const store = DocumentCosmos.create('bad-partition')
      .configure(OPTIONS)
      .native({ partitioner: () => '' })
      .attach();
    assert.throws(() => store.partitionOf('items', 'k'), DeveloperError);
    const fixed = DocumentCosmos.create('fixed-partition').configure(OPTIONS).attach();
    assert.equal(fixed.partitionOf('items', 'k'), '_');
  });

  test('[3.1.5] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentCosmosConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['endpoint', 'key', 'database', 'container']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });

  test('[3.1.6] a request waits at most 60 s by default (dsr.10.3), a tuning field of the config', () => {
    assert.equal(DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS, 60_000);
    const keys = {
      DOCUMENT_COSMOS_ENDPOINT: 'https://x.documents.azure.com/',
      DOCUMENT_COSMOS_DATABASE: 'x',
    };
    config.load({ sources: [testTool.source(keys)] });
    assert.equal(config.get(DocumentCosmosConfig).requestTimeoutMs, 60_000);
    config.$testReset();
    config.load({
      sources: [testTool.source({ ...keys, DOCUMENT_COSMOS_REQUEST_TIMEOUT_MS: '0' })],
    });
    assert.equal(config.get(DocumentCosmosConfig).requestTimeoutMs, 0);
    assert.equal(
      registry
        .decoratorsOf(DocumentCosmosConfig, { member: 'requestTimeoutMs' })
        .some((e) => e.def.isA(registry.get(Sealed))),
      false,
    );
  });
});

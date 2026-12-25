import { once } from 'node:events';
import { createServer } from 'node:net';
import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentTimeoutError, DocumentUnavailableError } from '@leyyo/document';
import { azureCredentials } from '@leyyo/cloud-azure';
import * as driver from '@leyyo/document-cosmos';
import {
  DOCUMENT_COSMOS_CONFIG,
  DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentCosmos,
  DocumentCosmosConfig,
} from '@leyyo/document-cosmos';
import { cosmos } from '@leyyo/document-cosmos/sdk';

/** Options that are never used to connect. */
const OPTIONS = { endpoint: 'http://127.0.0.1:1', database: 'x' };

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('setup without a server', () => {
  test('[document-t108] the client does not exist before connecting', async () => {
    const store = DocumentCosmos.create('early').configure(OPTIONS).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[document-t109] connecting with its config but without an endpoint or database is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentCosmos.create().configure(DOCUMENT_COSMOS_CONFIG).attach();
    await assert.rejects(store.connect(), ConfigLoadError);
  });

  test('[document-t110] re-exports the SDK from /sdk only; transactions and no unique indexes', () => {
    assert.equal(typeof cosmos.CosmosClient, 'function');
    assert.equal('cosmos' in driver, false);
    const store = DocumentCosmos.create('caps').configure(OPTIONS).attach();
    testMatch.same(store.capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[document-t111] a partitioner that gives no value is a developer error', () => {
    const store = DocumentCosmos.create('bad-partition')
      .configure(OPTIONS)
      .native({ partitioner: () => '' })
      .attach();
    assert.throws(() => store.partitionOf('items', 'k'), DeveloperError);
    const fixed = DocumentCosmos.create('fixed-partition').configure(OPTIONS).attach();
    assert.equal(fixed.partitionOf('items', 'k'), '_');
  });

  test('[document-t112] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentCosmosConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of [
      'endpoint',
      'key',
      'database',
      'container',
      'tenantId',
      'clientId',
      'clientSecret',
      'clientCertificatePath',
      'clientCertificatePassword',
      'federatedTokenFile',
      'managedIdentityClientId',
      'authorityHost',
      'insecure',
    ]) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });

  test('[document-t113] a request waits at most 60 s by default (dsr.10.3), a tuning field of the config', () => {
    assert.equal(DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS, 60_000);
    const keys = {
      DOCUMENT_COSMOS_ENDPOINT: 'https://x.documents.azure.com/',
      DOCUMENT_COSMOS_DATABASE: 'x',
    };
    config.load({ sources: [testTool.source(keys)] });
    assert.equal(config.get(DocumentCosmosConfig).requestTimeoutMs, undefined);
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

  test('[document-t386] with the config, requestTimeout of .native(...) is the limit of a call instead of the default', async () => {
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      onTestFinished(() => {
        socket.destroy();
      });
    });
    server.listen(0, '127.0.0.1');
    onTestFinished(() => {
      server.close();
    });
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    config.load({
      sources: [
        testTool.source({
          DOCUMENT_COSMOS_ENDPOINT: `http://127.0.0.1:${String(address.port)}/`,
          DOCUMENT_COSMOS_DATABASE: 'x',
          DOCUMENT_COSMOS_KEY: 'a2V5',
        }),
      ],
    });
    const store = DocumentCosmos.create()
      .configure(DOCUMENT_COSMOS_CONFIG)
      .native({ client: { connectionPolicy: { requestTimeout: 200 } } })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.ok(
      error instanceof DocumentTimeoutError || error instanceof DocumentUnavailableError,
      String(error),
    );
  });

  test('[document-t114] the Entra ID fields of @leyyo/cloud-azure are read under DOCUMENT_COSMOS_*', () => {
    config.load({
      sources: [
        testTool.source({
          DOCUMENT_COSMOS_ENDPOINT: 'https://x.documents.azure.com/',
          DOCUMENT_COSMOS_DATABASE: 'x',
          DOCUMENT_COSMOS_TENANT_ID: 'tenant',
          DOCUMENT_COSMOS_MANAGED_IDENTITY_CLIENT_ID: 'store-identity',
        }),
      ],
    });
    testMatch.like(config.get(DocumentCosmosConfig), {
      tenantId: 'tenant',
      managedIdentityClientId: 'store-identity',
    });
  });

  test('[document-t115] the account key signs when set, else the Entra ID credential', async () => {
    const asked: unknown[] = [];
    const credentialOf = vi.spyOn(azureCredentials, 'credentialOf').mockImplementation((o) => {
      asked.push(o.managedIdentityClientId);
      return {
        getToken: () =>
          Promise.resolve({ token: 'entra-token', expiresOnTimestamp: Date.now() + 3_600_000 }),
      };
    });
    try {
      const keyed = DocumentCosmos.create('keyed')
        .configure({ ...OPTIONS, key: 'a2V5' })
        .native({ client: { connectionPolicy: { requestTimeout: 500 } } })
        .attach();
      await assert.rejects(keyed.connect(), DocumentUnavailableError);
      assert.deepEqual(asked, []);
      const entra = DocumentCosmos.create('entra')
        .configure({ ...OPTIONS, managedIdentityClientId: 'store-identity' })
        .native({ client: { connectionPolicy: { requestTimeout: 500 } } })
        .attach();
      await assert.rejects(entra.connect(), DocumentUnavailableError);
      assert.deepEqual(asked, ['store-identity']);
    } finally {
      credentialOf.mockRestore();
    }
  });

  test('[document-t116] an account key and Entra ID options together are a developer error', async () => {
    const store = DocumentCosmos.create('both')
      .configure({ ...OPTIONS, key: 'a2V5', clientSecret: 's', tenantId: 't', clientId: 'c' })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.equal((error as DeveloperError).code, 'leyyo.document.cosmos.repeated-credential');
  });
});

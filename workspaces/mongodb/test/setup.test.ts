import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import * as driver from '@leyyo/document-mongodb';
import {
  DOCUMENT_MONGODB_CONFIG,
  DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS,
  DocumentMongodb,
  DocumentMongodbConfig,
} from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';

/** Options that are never used to connect. */
const OPTIONS = { url: 'mongodb://127.0.0.1:1', database: 'x' };

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('setup without a server', () => {
  test('[document-t192] the client does not exist before connecting', async () => {
    const store = DocumentMongodb.create('early').configure(OPTIONS).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[document-t193] connecting with its config but without a URL or database is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentMongodb.create().configure(DOCUMENT_MONGODB_CONFIG).attach();
    await assert.rejects(store.connect(), ConfigLoadError);
  });

  test('[document-t194] re-exports the driver from /sdk only and reports its capabilities', () => {
    assert.equal(typeof mongodb.MongoClient, 'function');
    assert.equal('mongodb' in driver, false);
    testMatch.same(DocumentMongodb.create('caps').configure(OPTIONS).attach().capabilities, {
      hasUniqueIndexes: true,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[document-t195] an unreachable server is DocumentUnavailableError', async () => {
    const store = DocumentMongodb.create('down')
      .configure({ url: 'mongodb://127.0.0.1:1/?directConnection=true', database: 'x' })
      .native({ serverSelectionTimeoutMS: 200 })
      .attach();
    await assert.rejects(store.connect(), DocumentUnavailableError);
    assert.equal(store.isConnected, false);
  });

  test('[document-t196] a URL the driver cannot read is a DeveloperError, never retried as unavailable', async () => {
    const store = DocumentMongodb.create('wrong')
      .configure({ url: 'nonsense://127.0.0.1', database: 'x' })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.ok(error instanceof DeveloperError);
    assert.ok(!(error instanceof DocumentUnavailableError));
    assert.equal(error.code, 'leyyo.document.mongodb.bad-settings');
    assert.equal(store.isConnected, false);
  });

  test('[document-t380] a database name the driver refuses is a DeveloperError, and no client is connected for it', async () => {
    const connect = vi
      .spyOn(mongodb.MongoClient.prototype, 'connect')
      .mockResolvedValue(undefined as never);
    const close = vi.spyOn(mongodb.MongoClient.prototype, 'close');
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const store = DocumentMongodb.create('dotted')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'a.b' })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.document.mongodb.bad-settings');
    assert.equal(connect.mock.calls.length, 0);
    assert.equal(close.mock.calls.length, 1);
    assert.equal(store.isConnected, false);
  });

  test('[document-t197] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentMongodbConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['url', 'database', 'username', 'password', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });

  test('[document-t198] a socket waits at most 5 min and the pool 10 s by default (dsr.10.3); the options win over .native(...), 0 is none', async () => {
    assert.equal(DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS, 300_000);
    assert.equal(DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS, 10_000);
    config.load({
      sources: [
        testTool.source({ DOCUMENT_MONGODB_URL: OPTIONS.url, DOCUMENT_MONGODB_DATABASE: 'x' }),
      ],
    });
    testMatch.like(config.get(DocumentMongodbConfig), {
      socketTimeoutMs: undefined,
      acquireTimeoutMs: undefined,
    });
    vi.spyOn(mongodb.MongoClient.prototype, 'connect').mockImplementation(function (
      this: InstanceType<typeof mongodb.MongoClient>,
    ) {
      return Promise.resolve(this);
    });
    try {
      const limitsOf = async (
        name: string,
        own: { socketTimeoutMs?: number; acquireTimeoutMs?: number },
        native: { socketTimeoutMS?: number; waitQueueTimeoutMS?: number },
      ): Promise<[number | undefined, number | undefined]> => {
        const store = DocumentMongodb.create(name)
          .configure({ ...OPTIONS, ...own })
          .native(native)
          .attach();
        await store.connect();
        const { socketTimeoutMS, waitQueueTimeoutMS } = store.native.options;
        await store.close();
        return [socketTimeoutMS, waitQueueTimeoutMS];
      };
      testMatch.same(await limitsOf('plain', {}, {}), [300_000, 10_000]);
      testMatch.same(
        await limitsOf('native', {}, { socketTimeoutMS: 1000, waitQueueTimeoutMS: 100 }),
        [1000, 100],
      );
      testMatch.same(
        await limitsOf('own', { socketTimeoutMs: 2000 }, { socketTimeoutMS: 1000 }),
        [2000, 10_000],
      );
      testMatch.same(
        await limitsOf('none', { socketTimeoutMs: 0, acquireTimeoutMs: 0 }, {}),
        [0, 0],
      );
    } finally {
      vi.restoreAllMocks();
    }
    for (const field of ['socketTimeoutMs', 'acquireTimeoutMs']) {
      assert.equal(
        registry
          .decoratorsOf(DocumentMongodbConfig, { member: field })
          .some((e) => e.def.isA(registry.get(Sealed))),
        false,
        field,
      );
    }
  });
});

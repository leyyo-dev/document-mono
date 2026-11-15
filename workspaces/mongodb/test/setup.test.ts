import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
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
  test('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentMongodb.create('early').configure(OPTIONS).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[3.1.2] connecting with its config but without a URL or database is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentMongodb.create().configure(DOCUMENT_MONGODB_CONFIG).attach();
    await assert.rejects(store.connect(), ConfigLoadError);
  });

  test('[3.1.3] re-exports the driver and reports its capabilities', () => {
    assert.equal(typeof mongodb.MongoClient, 'function');
    testMatch.same(DocumentMongodb.create('caps').configure(OPTIONS).attach().capabilities, {
      hasUniqueIndexes: true,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[3.1.4] an unreachable server is DocumentUnavailableError', async () => {
    const store = DocumentMongodb.create('down')
      .configure({ url: 'mongodb://127.0.0.1:1/?directConnection=true', database: 'x' })
      .native({ serverSelectionTimeoutMS: 200 })
      .attach();
    await assert.rejects(store.connect(), DocumentUnavailableError);
    assert.equal(store.isConnected, false);
  });

  test('[3.1.5] a URL the driver cannot read is a DeveloperError, never retried as unavailable', async () => {
    const store = DocumentMongodb.create('wrong')
      .configure({ url: 'nonsense://127.0.0.1', database: 'x' })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.ok(error instanceof DeveloperError);
    assert.ok(!(error instanceof DocumentUnavailableError));
    assert.equal(error.code, 'leyyo.document.mongodb.bad-settings');
    assert.equal(store.isConnected, false);
  });

  test('[3.1.6] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentMongodbConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['url', 'database', 'username', 'password']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });
});

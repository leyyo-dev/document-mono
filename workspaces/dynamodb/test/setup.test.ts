import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { config, DeveloperError, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { DocumentDynamodb, DocumentDynamodbConfig, dynamodb } from '@leyyo/document-dynamodb';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  test('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentDynamodb.create('early').configure({}).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[3.1.2] re-exports the SDK and reports its capabilities', () => {
    assert.equal(typeof dynamodb.DynamoDBClient, 'function');
    testMatch.same(DocumentDynamodb.create('caps').configure({}).attach().capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[3.1.3] an unreachable endpoint is DocumentUnavailableError', async () => {
    const store = DocumentDynamodb.create('down')
      .configure({ endpoint: 'http://127.0.0.1:1', region: 'local', tablePrefix: '' })
      .native({ maxAttempts: 1, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
      .attach();
    await assert.rejects(store.connect(), DocumentUnavailableError);
  });

  test('[3.1.4] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentDynamodbConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['region', 'endpoint', 'tablePrefix']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });
});

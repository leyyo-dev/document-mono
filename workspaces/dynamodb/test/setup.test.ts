import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import * as driver from '@leyyo/document-dynamodb';
import {
  DOCUMENT_DYNAMODB_CONFIG,
  DocumentDynamodb,
  DocumentDynamodbConfig,
} from '@leyyo/document-dynamodb';
import { dynamodb, dynamodbDocument } from '@leyyo/document-dynamodb/sdk';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('setup without a server', () => {
  test('[document-t149] the client does not exist before connecting', async () => {
    const store = DocumentDynamodb.create('early').configure({}).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[document-t150] re-exports the SDK from /sdk only and reports its capabilities', () => {
    assert.equal(typeof dynamodb.DynamoDBClient, 'function');
    assert.equal(typeof dynamodbDocument.DynamoDBDocumentClient, 'function');
    assert.equal('dynamodb' in driver, false);
    assert.equal('dynamodbDocument' in driver, false);
    testMatch.same(DocumentDynamodb.create('caps').configure({}).attach().capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[document-t151] an unreachable endpoint is DocumentUnavailableError', async () => {
    const store = DocumentDynamodb.create('down')
      .configure({ endpoint: 'http://127.0.0.1:1', region: 'local', tablePrefix: '' })
      .native({ maxAttempts: 1, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
      .attach();
    await assert.rejects(store.connect(), DocumentUnavailableError);
  });

  test('[document-t152] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentDynamodbConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['region', 'endpoint', 'tablePrefix', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
    assert.equal(isSealed('profile'), true);
  });

  test('[document-t153] the credential fields of @leyyo/cloud-aws are read under DOCUMENT_DYNAMODB_*', () => {
    vi.stubEnv('DOCUMENT_DYNAMODB_PROFILE', 'dev');
    vi.stubEnv('DOCUMENT_DYNAMODB_ROLE_ARN', 'arn:aws:iam::1:role/store');
    vi.stubEnv('DOCUMENT_DYNAMODB_ROLE_SESSION_NAME', 'orders');
    try {
      const store = DocumentDynamodb.create().configure(DOCUMENT_DYNAMODB_CONFIG).attach();
      config.load({ sources: [envSource()] });
      testMatch.like(store.$leyyo.options(), {
        profile: 'dev',
        roleArn: 'arn:aws:iam::1:role/store',
        roleSessionName: 'orders',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('[document-t154] credential options that do not fit together fail at connect, before DynamoDB', async () => {
    const store = DocumentDynamodb.create('misfit')
      .configure({ region: 'local', externalId: 'ext' })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.equal((error as DeveloperError).code, 'leyyo.cloud.aws.missing-role');
  });
});

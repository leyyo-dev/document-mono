import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import * as driver from '@leyyo/document-dynamodb';
import {
  DOCUMENT_DYNAMODB_CONFIG,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS,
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
      hasConcurrentIndexes: true,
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

  test('[document-t296] the waits and the fill width of the indexes are read from DOCUMENT_DYNAMODB_INDEX_*; their defaults without them', () => {
    const defaults = DocumentDynamodb.create('plain').configure(DOCUMENT_DYNAMODB_CONFIG).attach();
    vi.stubEnv('DOCUMENT_DYNAMODB_TUNED_INDEX_WAIT_MS', '900000');
    vi.stubEnv('DOCUMENT_DYNAMODB_TUNED_INDEX_REFRESH_MS', '15000');
    vi.stubEnv('DOCUMENT_DYNAMODB_TUNED_INDEX_FILL_SEGMENT_COUNT', '16');
    try {
      const tuned = DocumentDynamodb.create('tuned').configure(DOCUMENT_DYNAMODB_CONFIG).attach();
      config.load({ sources: [envSource()] });
      testMatch.like(tuned.$leyyo.options(), {
        indexWaitMs: 900_000,
        indexRefreshMs: 15_000,
        indexFillSegmentCount: 16,
      });
      // A quarter of a minute and the 5 s of a write under way.
      assert.equal(tuned.indexes.settleMs, 20_000);
      testMatch.like(defaults.$leyyo.options(), {
        indexWaitMs: DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS,
        indexRefreshMs: DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS,
        indexFillSegmentCount: DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT,
      });
      assert.equal(defaults.indexes.settleMs, 65_000);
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

  test('[document-t387] a timeout in the handler options of .native(...) wins over the default, the options of the store over both', async () => {
    const handled = async (
      name: string,
      own: { connectTimeoutMs?: number },
    ): Promise<Record<string, unknown>> => {
      const send = vi
        .spyOn(dynamodbDocument.DynamoDBDocumentClient.prototype, 'send')
        .mockResolvedValue({} as never);
      const store = DocumentDynamodb.create(name)
        .configure({ endpoint: 'http://127.0.0.1:1', region: 'local', ...own })
        .native({
          credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
          requestHandler: { connectionTimeout: 111, requestTimeout: 222 },
        })
        .attach();
      try {
        await store.connect();
        const { requestHandler } = store.native.config;
        // The handler reads its options when the first request goes out.
        return { ...((await Reflect.get(requestHandler, 'configProvider')) as object) };
      } finally {
        send.mockRestore();
      }
    };
    testMatch.like(await handled('native', {}), {
      connectionTimeout: 111,
      requestTimeout: 222,
      throwOnRequestTimeout: true,
    });
    testMatch.like(await handled('own', { connectTimeoutMs: 333 }), {
      connectionTimeout: 333,
      requestTimeout: 222,
    });
  });
});

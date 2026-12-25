import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentAuthenticationError,
  DocumentConflictError,
  DocumentQuotaError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { documentFailureSuite } from '@leyyo/document-testing';

// The tests of unprocessed keys stand in for an open store, which would have loaded the SDK. A
// store that cannot open at a closed port loads it, in the sources and in the built package alike.
beforeAll(async () => {
  const closed = DocumentDynamodb.create('closed-port')
    .configure({ region: 'local', endpoint: 'http://127.0.0.1:1' })
    .native({ maxAttempts: 1 })
    .attach();
  await assert.rejects(closed.connect(), DocumentUnavailableError);
  documents.$testReset();
}, 30_000);

afterEach(() => {
  documents.$testReset();
});

/** An error as the SDK gives it. */
const sdkError = (name: string, fields: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(`${name} failed`), { name, ...fields });

describe('error mapping', () => {
  const store = (): DocumentDynamodb =>
    DocumentDynamodb.create('mapping').configure({ region: 'local' }).attach();

  test('[document-t141] throttling is DocumentQuotaError and leaves the store up', () => {
    const db = store();
    for (const name of [
      'ThrottlingException',
      'ProvisionedThroughputExceededException',
      'RequestLimitExceeded',
    ]) {
      const error = db.mapError(sdkError(name, { $metadata: { httpStatusCode: 400 } }), 'get');
      assert.ok(error instanceof DocumentQuotaError, name);
      assert.ok(!(error instanceof ServiceUnavailableError), name);
    }
  });

  test('[document-t142] a transaction cancelled by another one is DocumentConflictError', () => {
    const error = store().mapError(
      sdkError('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
      }),
      'transaction',
    );
    assert.ok(error instanceof DocumentConflictError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[document-t143] a transaction cancelled by throttling is DocumentQuotaError', () => {
    const error = store().mapError(
      sdkError('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'None' }, { Code: 'ThrottlingError' }],
      }),
      'transaction',
    );
    assert.ok(error instanceof DocumentQuotaError);
  });

  test('[document-t144] a call that ran out of time is DocumentTimeoutError; a socket that did not connect is unavailable', () => {
    const db = store();
    const slow = sdkError('TimeoutError', { code: 'ETIMEDOUT' });
    slow.message =
      '@smithy/node-http-handler - a request has exceeded the configured 100 ms requestTimeout.';
    const idle = sdkError('TimeoutError');
    idle.message =
      '@smithy/node-http-handler - the request socket timed out after 100 ms of inactivity.';
    for (const e of [slow, idle]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentTimeoutError, e.message);
      assert.ok(!(error instanceof ServiceUnavailableError), e.message);
    }
    const unreachable = sdkError('TimeoutError');
    unreachable.message =
      '@smithy/node-http-handler - the request socket did not establish a connection with the server within the configured timeout of 100 ms.';
    const reset = sdkError('TimeoutError', { code: 'ECONNRESET', syscall: 'read' });
    for (const e of [unreachable, reset]) {
      assert.ok(db.mapError(e, 'get') instanceof DocumentUnavailableError, e.message);
    }
  });

  test('[document-t145] refused credentials are DocumentAuthenticationError, not unavailable', () => {
    const error = store().mapError(
      sdkError('UnrecognizedClientException', { $metadata: { httpStatusCode: 400 } }),
      'get',
    );
    assert.ok(error instanceof DocumentAuthenticationError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[document-t146] only a refused connection is DocumentUnavailableError; a 5xx is an answer', () => {
    const db = store();
    assert.ok(
      db.mapError(sdkError('Error', { code: 'ECONNREFUSED' }), 'get') instanceof
        DocumentUnavailableError,
    );
    const busy = sdkError('ServiceUnavailable', { $metadata: { httpStatusCode: 503 } });
    assert.ok(db.mapError(busy, 'get') instanceof DocumentQuotaError);
    const failed = sdkError('InternalServerError', { $metadata: { httpStatusCode: 500 } });
    assert.ok(db.mapError(failed, 'get') instanceof DocumentStoreError);
  });
});

describe('keys left unprocessed', () => {
  /** A store whose client answers BatchGetItem with `answer`, counting the calls. */
  const storeWith = (answer: (keys: { pk: string }[], call: number) => object) => {
    const db = DocumentDynamodb.create('unprocessed').configure({ region: 'local' }).attach();
    const sent: number[] = [];
    const client = {
      send: (command: { input: { RequestItems: Record<string, { Keys: { pk: string }[] }> } }) => {
        const keys = command.input.RequestItems['items']?.Keys ?? [];
        sent.push(keys.length);
        return Promise.resolve(answer(keys, sent.length));
      },
    };
    vi.spyOn(db, 'isConnected', 'get').mockReturnValue(true);
    vi.spyOn(db, 'connected', 'get').mockReturnValue({
      raw: {} as never,
      client: client as never,
      tablePrefix: '',
    });
    return { collection: db.collection('items'), sent };
  };
  const item = (pk: string) => ({ pk, v: { name: pk }, cas: 'c1' });

  test('[document-t147] are asked again after a wait until every key is read', async () => {
    const { collection, sent } = storeWith((keys, call) =>
      call < 3
        ? {
            Responses: { items: [item(keys[0]?.pk ?? '')] },
            UnprocessedKeys: { items: { Keys: keys.slice(1) } },
          }
        : { Responses: { items: keys.map((k) => item(k.pk)) } },
    );
    const found = await collection.getMany(['a', 'b', 'c', 'd']);
    assert.deepEqual(
      found.map((r) => r?.key),
      ['a', 'b', 'c', 'd'],
    );
    // Each call asks only for the keys the one before left.
    assert.deepEqual(sent, [4, 3, 2]);
  });

  test('[document-t148] a table that keeps throttling ends in DocumentQuotaError after a limited number of tries', async () => {
    const { collection, sent } = storeWith((keys) => ({
      Responses: { items: [] },
      UnprocessedKeys: { items: { Keys: keys } },
    }));
    const error = await collection.getMany(['a', 'b']).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof DocumentQuotaError);
    assert.ok(!(error instanceof ServiceUnavailableError));
    // The first try and 8 more.
    assert.equal(sent.length, 9);
  }, 20_000);
});

documentFailureSuite(
  () => ({
    store: [
      sdkError('ThrottlingException'),
      sdkError('TimeoutError'),
      sdkError('ExpiredTokenException'),
      sdkError('InternalServerError', { $metadata: { httpStatusCode: 500 } }),
      sdkError('TransactionConflictException'),
    ],
  }),
  (client) => {
    const store = DocumentDynamodb.create('failing').configure({ region: 'local' }).attach();
    // Open, on the client that fails.
    Object.assign(store, { _connected: { raw: client, client, tablePrefix: '' } });
    return store.collection('orders');
  },
  // The table is there, without indexes, so the write itself fails.
  (_name, [command]) =>
    command?.constructor.name === 'DescribeTableCommand'
      ? { Table: { TableStatus: 'ACTIVE' } }
      : undefined,
);

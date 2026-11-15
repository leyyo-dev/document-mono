import { afterEach, describe, test } from 'vitest';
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

afterEach(() => {
  documents.$testReset();
});

/** An error as the SDK gives it. */
const sdkError = (name: string, fields: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(`${name} failed`), { name, ...fields });

describe('[4.1] error mapping', () => {
  const store = (): DocumentDynamodb =>
    DocumentDynamodb.create('mapping').configure({ region: 'local' }).attach();

  test('[4.1.1] throttling is DocumentQuotaError and leaves the store up', () => {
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

  test('[4.1.2] a transaction cancelled by another one is DocumentConflictError', () => {
    const error = store().mapError(
      sdkError('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
      }),
      'transaction',
    );
    assert.ok(error instanceof DocumentConflictError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[4.1.3] a transaction cancelled by throttling is DocumentQuotaError', () => {
    const error = store().mapError(
      sdkError('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'None' }, { Code: 'ThrottlingError' }],
      }),
      'transaction',
    );
    assert.ok(error instanceof DocumentQuotaError);
  });

  test('[4.1.4] a call that ran out of time is DocumentTimeoutError; a socket that did not connect is unavailable', () => {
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

  test('[4.1.5] refused credentials are DocumentAuthenticationError, not unavailable', () => {
    const error = store().mapError(
      sdkError('UnrecognizedClientException', { $metadata: { httpStatusCode: 400 } }),
      'get',
    );
    assert.ok(error instanceof DocumentAuthenticationError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[4.1.6] only a refused connection is DocumentUnavailableError; a 5xx is an answer', () => {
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

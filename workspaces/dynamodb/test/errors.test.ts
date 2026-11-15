import { afterEach, describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentAuthenticationError,
  DocumentConflictError,
  DocumentQuotaError,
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

  it('[4.1.1] throttling is DocumentQuotaError and leaves the store up', () => {
    const db = store();
    for (const name of [
      'ThrottlingException',
      'ProvisionedThroughputExceededException',
      'RequestLimitExceeded',
    ]) {
      const error = db.mapError(sdkError(name, { $metadata: { httpStatusCode: 400 } }), 'get');
      expect(error, name).toBeInstanceOf(DocumentQuotaError);
      expect(error, name).not.toBeInstanceOf(ServiceUnavailableError);
    }
  });

  it('[4.1.2] a transaction cancelled by another one is DocumentConflictError', () => {
    const error = store().mapError(
      sdkError('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }],
      }),
      'transaction',
    );
    expect(error).toBeInstanceOf(DocumentConflictError);
    expect(error).not.toBeInstanceOf(ServiceUnavailableError);
  });

  it('[4.1.3] a transaction cancelled by throttling is DocumentQuotaError', () => {
    const error = store().mapError(
      sdkError('TransactionCanceledException', {
        CancellationReasons: [{ Code: 'None' }, { Code: 'ThrottlingError' }],
      }),
      'transaction',
    );
    expect(error).toBeInstanceOf(DocumentQuotaError);
  });

  it('[4.1.4] a call that ran out of time is DocumentTimeoutError; a socket that did not connect is unavailable', () => {
    const db = store();
    const slow = sdkError('TimeoutError', { code: 'ETIMEDOUT' });
    slow.message =
      '@smithy/node-http-handler - a request has exceeded the configured 100 ms requestTimeout.';
    const idle = sdkError('TimeoutError');
    idle.message =
      '@smithy/node-http-handler - the request socket timed out after 100 ms of inactivity.';
    for (const e of [slow, idle]) {
      const error = db.mapError(e, 'get');
      expect(error, e.message).toBeInstanceOf(DocumentTimeoutError);
      expect(error, e.message).not.toBeInstanceOf(ServiceUnavailableError);
    }
    const unreachable = sdkError('TimeoutError');
    unreachable.message =
      '@smithy/node-http-handler - the request socket did not establish a connection with the server within the configured timeout of 100 ms.';
    const reset = sdkError('TimeoutError', { code: 'ECONNRESET', syscall: 'read' });
    for (const e of [unreachable, reset]) {
      expect(db.mapError(e, 'get'), e.message).toBeInstanceOf(DocumentUnavailableError);
    }
  });

  it('[4.1.5] refused credentials are DocumentAuthenticationError, not unavailable', () => {
    const error = store().mapError(
      sdkError('UnrecognizedClientException', { $metadata: { httpStatusCode: 400 } }),
      'get',
    );
    expect(error).toBeInstanceOf(DocumentAuthenticationError);
    expect(error).not.toBeInstanceOf(ServiceUnavailableError);
  });

  it('[4.1.6] a failing service and a refused connection stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [
      sdkError('InternalServerError', { $metadata: { httpStatusCode: 500 } }),
      sdkError('ServiceUnavailable', { $metadata: { httpStatusCode: 503 } }),
      sdkError('Error', { code: 'ECONNREFUSED' }),
    ]) {
      expect(db.mapError(e, 'get'), e.name).toBeInstanceOf(DocumentUnavailableError);
    }
  });
});

import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentConflictError,
  DocumentQuotaError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';

afterEach(() => {
  documents.$testReset();
});

/** An error as the SDK gives it: its status code in `code`. */
const sdkError = (code: number | string, name = 'ErrorResponse'): Error =>
  Object.assign(new Error(`Cosmos DB failed with ${String(code)}`), { name, code });

describe('error mapping', () => {
  const store = (): DocumentCosmos =>
    DocumentCosmos.create('mapping')
      .configure({ endpoint: 'http://127.0.0.1:1', database: 'x' })
      .attach();

  test('[document-t103] 429 is DocumentQuotaError and leaves the store up', () => {
    const error = store().mapError(sdkError(429), 'get');
    assert.ok(error instanceof DocumentQuotaError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[document-t104] 408 and the timeout of the SDK are DocumentTimeoutError', () => {
    const db = store();
    for (const e of [sdkError(408), sdkError('TimeoutError', 'TimeoutError')]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentTimeoutError, e.message);
      assert.ok(!(error instanceof ServiceUnavailableError), e.message);
    }
  });

  test('[document-t105] 449 (another write got in the way) is DocumentConflictError', () => {
    const error = store().mapError(sdkError(449), 'patch');
    assert.ok(error instanceof DocumentConflictError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[document-t106] only a connection that cannot reach the store is DocumentUnavailableError; 500 and 503 are answers', () => {
    const db = store();
    assert.ok(
      db.mapError(sdkError('ECONNREFUSED', 'Error'), 'get') instanceof DocumentUnavailableError,
    );
    assert.ok(db.mapError(sdkError(503), 'get') instanceof DocumentQuotaError);
    const failed = db.mapError(sdkError(500), 'get');
    assert.ok(!(failed instanceof ServiceUnavailableError));
  });

  test('[document-t107] a failed operation of a transactional batch maps like a single call', () => {
    // The status of the failed operation, as the batch answers it (no SDK error to map).
    const db = store() as unknown as {
      _batchFailed(steps: readonly unknown[], status: number, cause: unknown): unknown;
    };
    const batchFailed = (status: number): unknown => db._batchFailed([], status, undefined);
    assert.ok(batchFailed(429) instanceof DocumentQuotaError);
    assert.ok(batchFailed(503) instanceof DocumentQuotaError);
    assert.ok(batchFailed(408) instanceof DocumentTimeoutError);
    assert.ok(batchFailed(449) instanceof DocumentConflictError);
    assert.ok(batchFailed(500) instanceof DocumentStoreError);
  });
});

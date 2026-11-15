import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentConflictError,
  DocumentQuotaError,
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

describe('[5.1] error mapping', () => {
  const store = (): DocumentCosmos =>
    DocumentCosmos.create('mapping')
      .configure({ endpoint: 'http://127.0.0.1:1', database: 'x' })
      .attach();

  test('[5.1.1] 429 is DocumentQuotaError and leaves the store up', () => {
    const error = store().mapError(sdkError(429), 'get');
    assert.ok(error instanceof DocumentQuotaError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[5.1.2] 408 and the timeout of the SDK are DocumentTimeoutError', () => {
    const db = store();
    for (const e of [sdkError(408), sdkError('TimeoutError', 'TimeoutError')]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentTimeoutError, e.message);
      assert.ok(!(error instanceof ServiceUnavailableError), e.message);
    }
  });

  test('[5.1.3] 449 (another write got in the way) is DocumentConflictError', () => {
    const error = store().mapError(sdkError(449), 'patch');
    assert.ok(error instanceof DocumentConflictError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[5.1.4] 500, 503 and a refused connection stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [sdkError(500), sdkError(503), sdkError('ECONNREFUSED', 'Error')]) {
      assert.ok(db.mapError(e, 'get') instanceof DocumentUnavailableError, e.message);
    }
  });
});

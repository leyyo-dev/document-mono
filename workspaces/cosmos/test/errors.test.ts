import { afterEach, describe, expect, it } from 'vitest';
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

  it('[5.1.1] 429 is DocumentQuotaError and leaves the store up', () => {
    const error = store().mapError(sdkError(429), 'get');
    expect(error).toBeInstanceOf(DocumentQuotaError);
    expect(error).not.toBeInstanceOf(ServiceUnavailableError);
  });

  it('[5.1.2] 408 and the timeout of the SDK are DocumentTimeoutError', () => {
    const db = store();
    for (const e of [sdkError(408), sdkError('TimeoutError', 'TimeoutError')]) {
      const error = db.mapError(e, 'get');
      expect(error, e.message).toBeInstanceOf(DocumentTimeoutError);
      expect(error, e.message).not.toBeInstanceOf(ServiceUnavailableError);
    }
  });

  it('[5.1.3] 449 (another write got in the way) is DocumentConflictError', () => {
    const error = store().mapError(sdkError(449), 'patch');
    expect(error).toBeInstanceOf(DocumentConflictError);
    expect(error).not.toBeInstanceOf(ServiceUnavailableError);
  });

  it('[5.1.4] 500, 503 and a refused connection stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [sdkError(500), sdkError(503), sdkError('ECONNREFUSED', 'Error')]) {
      expect(db.mapError(e, 'get'), e.message).toBeInstanceOf(DocumentUnavailableError);
    }
  });
});

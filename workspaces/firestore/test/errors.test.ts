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
import { DocumentFirestore } from '@leyyo/document-firestore';

afterEach(() => {
  documents.$testReset();
});

// The gRPC status codes, as the SDK puts them in `code`.
const DEADLINE_EXCEEDED = 4;
const RESOURCE_EXHAUSTED = 8;
const ABORTED = 10;
const UNAVAILABLE = 14;
const UNAUTHENTICATED = 16;

/** An error as the SDK gives it. */
const grpcError = (code: number): Error =>
  Object.assign(new Error(`${String(code)} failed`), { code });

describe('[5.1] error mapping', () => {
  const store = (): DocumentFirestore => DocumentFirestore.create('mapping').configure({}).attach();

  it('[5.1.1] the busy, slow, aborted and unauthenticated codes leave the store up', () => {
    const db = store();
    const cases: [number, unknown][] = [
      [RESOURCE_EXHAUSTED, DocumentQuotaError],
      [DEADLINE_EXCEEDED, DocumentTimeoutError],
      [ABORTED, DocumentConflictError],
      [UNAUTHENTICATED, DocumentAuthenticationError],
    ];
    for (const [code, cls] of cases) {
      const error = db.mapError(grpcError(code), 'get');
      expect(error, String(code)).toBeInstanceOf(cls);
      expect(error, String(code)).not.toBeInstanceOf(ServiceUnavailableError);
    }
  });

  it('[5.1.2] UNAVAILABLE stays DocumentUnavailableError', () => {
    expect(store().mapError(grpcError(UNAVAILABLE), 'get')).toBeInstanceOf(
      DocumentUnavailableError,
    );
  });
});

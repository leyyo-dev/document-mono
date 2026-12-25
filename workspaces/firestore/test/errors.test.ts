import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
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
import { documentFailureSuite } from '@leyyo/document-testing';

// The driver maps the SDK's errors once it loaded the SDK, on the first open of a store. A store
// that cannot open at a closed port loads it, in the sources and in the built package alike.
beforeAll(async () => {
  const closed = DocumentFirestore.create('closed-port')
    .configure({ projectId: 'x', emulatorHost: '127.0.0.1:1', pingTimeoutMs: 200 })
    .attach();
  await assert.rejects(closed.connect(), DocumentUnavailableError);
  documents.$testReset();
}, 30_000);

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

describe('error mapping', () => {
  const store = (): DocumentFirestore => DocumentFirestore.create('mapping').configure({}).attach();

  test('[document-t158] the busy, slow, aborted and unauthenticated codes leave the store up', () => {
    const db = store();
    const cases: [number, abstract new (...args: never[]) => object][] = [
      [RESOURCE_EXHAUSTED, DocumentQuotaError],
      [DEADLINE_EXCEEDED, DocumentTimeoutError],
      [ABORTED, DocumentConflictError],
      [UNAUTHENTICATED, DocumentAuthenticationError],
    ];
    for (const [code, cls] of cases) {
      const error = db.mapError(grpcError(code), 'get');
      assert.ok(error instanceof cls, String(code));
      assert.ok(!(error instanceof ServiceUnavailableError), String(code));
    }
  });

  test('[document-t159] UNAVAILABLE stays DocumentUnavailableError', () => {
    assert.ok(store().mapError(grpcError(UNAVAILABLE), 'get') instanceof DocumentUnavailableError);
  });
});

documentFailureSuite(
  () => ({
    store: [RESOURCE_EXHAUSTED, DEADLINE_EXCEEDED, ABORTED, UNAUTHENTICATED, UNAVAILABLE].map(
      grpcError,
    ),
  }),
  (client) => {
    const store = DocumentFirestore.create('failing').configure({ projectId: 'x' }).attach();
    // Open, on the client that fails.
    Object.assign(store, { _db: client });
    return store.collection('orders');
  },
);

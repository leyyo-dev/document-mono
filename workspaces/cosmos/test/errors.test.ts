import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentConflictError,
  DocumentExistsError,
  DocumentQuotaError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';
import { documentFailureSuite } from '@leyyo/document-testing';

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

describe('insert of a taken key', () => {
  /** The write of an insert, as the base calls it. */
  interface Writer {
    writeNew(key: string, value: Record<string, unknown>): Promise<string | undefined>;
  }
  /** A collection whose container is `container`. */
  const collectionOf = (container: unknown): Writer => {
    documents.$testReset();
    const store = DocumentCosmos.create('taken')
      .configure({ endpoint: 'http://127.0.0.1:1', database: 'x' })
      .attach();
    const collection = store.collection('orders');
    Object.defineProperty(collection, 'native', { get: () => container });
    return collection as unknown as Writer;
  };
  /** A container whose create fails with `failure` and whose read finds `found`. */
  const containerOf = (failure: Error, found: unknown): { reads: number; items: unknown } => {
    const container = {
      reads: 0,
      items: { create: () => Promise.reject(failure) },
      item: () => ({
        read: () => {
          container.reads += 1;
          return found instanceof Error
            ? Promise.reject(found)
            : Promise.resolve({ resource: found });
        },
      }),
    };
    return container;
  };
  /** The 500 of the emulator's gateway: no activity id, no header of the service. */
  const gatewayError = (): Error => Object.assign(sdkError(500), { headers: {} });

  test('[document-t313] 409 is DocumentExistsError without a read', async () => {
    const container = containerOf(sdkError(409), { id: 'orders:k1' });
    await assert.rejects(collectionOf(container).writeNew('k1', { a: 1 }), DocumentExistsError);
    assert.equal(container.reads, 0);
  });

  test('[document-t314] a 500 without an activity id (the emulator) is DocumentExistsError when the key has a document', async () => {
    const container = containerOf(gatewayError(), { id: 'orders:k1' });
    await assert.rejects(collectionOf(container).writeNew('k1', { a: 1 }), DocumentExistsError);
    assert.equal(container.reads, 1);
  });

  test('[document-t315] such a 500 comes out as it was when the key is free or the read fails', async () => {
    for (const found of [undefined, sdkError(500)]) {
      const failure = gatewayError();
      const container = containerOf(failure, found);
      await assert.rejects(collectionOf(container).writeNew('k1', { a: 1 }), (e) => {
        assert.equal(e, failure);
        return true;
      });
      assert.equal(container.reads, 1);
    }
  });

  test('[document-t316] a 500 of the service (with its activity id) is never read again', async () => {
    for (const failure of [
      Object.assign(sdkError(500), { activityId: 'a1' }),
      Object.assign(sdkError(500), { headers: { 'x-ms-activity-id': 'a1' } }),
    ]) {
      const container = containerOf(failure, { id: 'orders:k1' });
      await assert.rejects(collectionOf(container).writeNew('k1', { a: 1 }), (e) => {
        assert.ok(!(e instanceof DocumentExistsError));
        return true;
      });
      assert.equal(container.reads, 0);
    }
  });
});

documentFailureSuite(
  () => ({
    store: [sdkError(401), sdkError(408), sdkError(429), sdkError(449), sdkError('ECONNREFUSED')],
    document: [sdkError(409), sdkError(412)],
  }),
  (client) => {
    const store = DocumentCosmos.create('failing')
      .configure({ endpoint: 'http://127.0.0.1:1', database: 'x' })
      .attach();
    // Open, on the client that fails.
    Object.assign(store, { _connected: { client, database: client, container: client } });
    return store.collection('orders');
  },
);

import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { promises as dnsPromises } from 'node:dns';
import { networkErrors, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  DocumentConflictError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { documentFailureSuite } from '@leyyo/document-testing';
import { mongodb } from '@leyyo/document-mongodb/sdk';

// The store maps the driver's errors once it loaded the driver, on the first open of a store. A
// store that cannot open at a closed port loads it, in the sources and in the built package alike.
beforeAll(async () => {
  const closed = DocumentMongodb.create('closed-port')
    .configure({ url: 'mongodb://127.0.0.1:1', database: 'x' })
    .native({ serverSelectionTimeoutMS: 200 })
    .attach();
  await assert.rejects(closed.connect(), DocumentUnavailableError);
  documents.$testReset();
}, 30_000);

afterEach(() => {
  vi.restoreAllMocks();
  documents.$testReset();
});

describe('error mapping', () => {
  const store = (url = 'mongodb://127.0.0.1:1'): DocumentMongodb =>
    DocumentMongodb.create('mapping')
      .configure({ url, database: 'x' })
      .native({ serverSelectionTimeoutMS: 200 })
      .attach();

  test('[document-t175] an operation that ran out of time is DocumentTimeoutError and leaves the store up', () => {
    const error = store().mapError(new mongodb.MongoOperationTimeoutError('timed out'), 'get');
    assert.ok(error instanceof DocumentTimeoutError);
    assert.ok(!(error instanceof ServiceUnavailableError));
  });

  test('[document-t343] a write conflict of the server is DocumentConflictError and leaves the store up', () => {
    const conflict = new mongodb.MongoServerError({ message: 'WriteConflict', code: 112 });
    const error = store().mapError(conflict, 'transaction');
    assert.ok(error instanceof DocumentConflictError);
    assert.equal(error.params['op'], 'transaction');
  });

  test('[document-t176] a broken connection and a closed server stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [
      new mongodb.MongoNetworkError('connection reset'),
      new mongodb.MongoServerClosedError(),
    ]) {
      assert.ok(db.mapError(e, 'get') instanceof DocumentUnavailableError, e.name);
    }
  });

  test('[document-t177] a DNS failure of a mongodb+srv URL is DocumentUnavailableError, not a settings error', async () => {
    for (const code of ['ENOTFOUND', 'ETIMEOUT', 'ECONNREFUSED', 'ESERVFAIL', 'EAI_AGAIN']) {
      vi.spyOn(dnsPromises, 'resolve').mockRejectedValue(
        Object.assign(new Error(`querySrv ${code} _mongodb._tcp.cluster.example.com`), {
          code,
          syscall: 'querySrv',
        }),
      );
      const db = store('mongodb+srv://cluster.example.com');
      const error = await testTool.rejectionOf(db.connect());
      assert.ok(error instanceof DocumentUnavailableError, code);
      assert.equal(db.isConnected, false);
      vi.restoreAllMocks();
      documents.$testReset();
    }
  });

  test('[document-t201] a lookup failing with a network code of core, also in its cause, is DocumentUnavailableError', async () => {
    for (const code of networkErrors.codes) {
      const failure = new Error(`querySrv failed _mongodb._tcp.cluster.example.com`, {
        cause: Object.assign(new Error(code), { code }),
      });
      vi.spyOn(dnsPromises, 'resolve').mockRejectedValue(failure);
      const db = store('mongodb+srv://cluster.example.com');
      const error = await testTool.rejectionOf(db.connect());
      assert.ok(error instanceof DocumentUnavailableError, code);
      vi.restoreAllMocks();
      documents.$testReset();
    }
  });

  test('[document-t178] a socket that stopped answering and a long wait for a pooled connection are DocumentTimeoutError, the store stays up', () => {
    const db = store();
    const waited = Object.defineProperty(new Error('waited too long'), 'name', {
      value: 'MongoWaitQueueTimeoutError',
    });
    for (const e of [new mongodb.MongoNetworkTimeoutError('socket timed out'), waited]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentTimeoutError, e.name);
      assert.ok(!(error instanceof ServiceUnavailableError), e.name);
    }
  });
});

documentFailureSuite(
  () => ({
    store: [
      new mongodb.MongoOperationTimeoutError('timed out'),
      new mongodb.MongoNetworkError('connection reset'),
      new mongodb.MongoServerError({ message: 'WriteConflict', code: 112 }),
    ],
    document: [
      new mongodb.MongoServerError({ message: 'E11000 index: ux_a dup key', code: 11000 }),
    ],
  }),
  (client) => {
    const store = DocumentMongodb.create('failing')
      .configure({ url: 'mongodb://127.0.0.1:1', database: 'x' })
      .attach();
    // Open, on the client that fails.
    Object.assign(store, { _connected: { client, db: client } });
    return store.collection('orders');
  },
);

import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { config, ServiceUnavailableError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DocumentAuthenticationError,
  DocumentConflictError,
  DocumentQuotaError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  DocumentHost,
  documents,
} from '@leyyo/document';
import { DocumentCouchdb } from '@leyyo/document-couchdb';
import { documentFailureSuite } from '@leyyo/document-testing';

/** Servers to close after the test. */
const servers: Server[] = [];

afterEach(async () => {
  documents.$testReset();
  await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done))));
});

/** An error as `nano` gives it: the status in `statusCode`, CouchDB's name in `error`. */
const statusError = (statusCode: number, error = 'some_error'): Error =>
  Object.assign(new Error(`CouchDB failed with ${String(statusCode)}`), { statusCode, error });

/** A store that never connects. */
const store = (): DocumentCouchdb =>
  DocumentCouchdb.create('mapping')
    .configure({ url: 'http://127.0.0.1:1', database: 'x' })
    .attach();

describe('refused credentials at start', () => {
  test('[document-t363] a refused password fails the start at once with DocumentAuthenticationError, tried once: CouchDB locks an account after a few refusals', async () => {
    let requests = 0;
    let status = 401;
    const server = createServer((_request, response) => {
      requests++;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end('{"error":"unauthorized","reason":"Name or password is incorrect."}');
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const storeOn = (): DocumentCouchdb =>
      DocumentCouchdb.create('refused')
        .configure({ url: `http://127.0.0.1:${String(port)}`, database: 'x', eager: true })
        .attach();
    for (status of [401, 403]) {
      storeOn();
      requests = 0;
      config.load({ sources: [testTool.source({})] });
      const host = new DocumentHost();
      const error = await testTool.rejectionOf(host.connect());
      assert.ok(error instanceof DocumentAuthenticationError, String(error));
      testMatch.like(error.params, { connection: 'refused', op: 'connect' });
      assert.equal(requests, 1);
      await host.close();
      config.$testReset();
      documents.$testReset();
    }
    const db = storeOn();
    // A server that is not ready yet is still an unavailable one, so its start is tried again.
    status = 503;
    assert.ok((await testTool.rejectionOf(db.connect())) instanceof DocumentUnavailableError);
    server.closeAllConnections();
  });

  test('[document-t369] refused credentials are not sent again for two minutes, whoever opens the store: CouchDB would lock the account for everyone', async () => {
    let requests = 0;
    let status = 401;
    const server = createServer((_request, response) => {
      requests++;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(status === 200 ? '{"couchdb":"Welcome"}' : '{"error":"unauthorized"}');
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const db = DocumentCouchdb.create('locked')
      .configure({ url: `http://127.0.0.1:${String(port)}`, database: 'x' })
      .attach();
    for (let at = 0; at < 6; at++) {
      const error = await testTool.rejectionOf(db.connect());
      assert.ok(error instanceof DocumentAuthenticationError, String(error));
    }
    assert.equal(requests, 1);
    status = 200;
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 121_000);
    try {
      await db.connect();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(requests, 2);
    await db.close();
    server.closeAllConnections();
  });
});

describe('error mapping', () => {
  test('[document-t263] 401 and 403 are DocumentAuthenticationError, with connection, driver, op and the reason (dsr.10.4)', () => {
    const db = store();
    for (const status of [401, 403]) {
      const error = db.mapError(statusError(status, 'unauthorized'), 'get');
      assert.ok(error instanceof DocumentAuthenticationError, String(status));
      testMatch.like(error.params, {
        connection: 'mapping',
        driver: 'couchdb',
        op: 'get',
        reason: 'unauthorized',
      });
    }
  });

  test('[document-t264] 429 and 503 are DocumentQuotaError, 408 DocumentTimeoutError, 409 DocumentConflictError; none marks the store down', () => {
    const db = store();
    for (const [status, type] of [
      [429, DocumentQuotaError],
      [503, DocumentQuotaError],
      [408, DocumentTimeoutError],
      [409, DocumentConflictError],
    ] as const) {
      const error = db.mapError(statusError(status), 'put');
      assert.ok(error instanceof type, String(status));
      assert.ok(!(error instanceof ServiceUnavailableError), String(status));
    }
  });

  test('[document-t265] only a request that never reached the server is DocumentUnavailableError; a 500 is an answer', () => {
    const db = store();
    for (const e of [
      new Error('error happened in your connection. Reason: fetch failed'),
      new Error('fetch failed'),
      Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }),
    ]) {
      assert.ok(db.mapError(e, 'get') instanceof DocumentUnavailableError, e.message);
    }
    const failed = db.mapError(statusError(500, 'function_clause'), 'get');
    assert.ok(!(failed instanceof ServiceUnavailableError));
  });

  test('[document-t266] a request that runs out of requestTimeoutMs is DocumentTimeoutError, ambiguous for a write', async () => {
    // Answers the probe of the open; every other request hangs.
    const server = createServer((request, response) => {
      if (request.url === '/') {
        response.setHeader('content-type', 'application/json');
        response.end('{"couchdb":"Welcome"}');
      }
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const db = DocumentCouchdb.create('slow')
      .configure({ url: `http://127.0.0.1:${String(port)}`, database: 'x', requestTimeoutMs: 100 })
      .attach();
    await db.connect();
    const items = db.collection('items');
    const read = await testTool.rejectionOf(items.get('k'));
    assert.ok(read instanceof DocumentTimeoutError);
    testMatch.like(read.params, { connection: 'slow', driver: 'couchdb', timeoutMs: 100 });
    assert.equal(read.params['isAmbiguous'], undefined);
    const write = await testTool.rejectionOf(items.insert('k', { a: 1 }));
    assert.ok(write instanceof DocumentTimeoutError);
    assert.equal(write.params['isAmbiguous'], true);
    server.closeAllConnections();
  });
});

documentFailureSuite(
  () => ({
    store: [
      statusError(401),
      statusError(408),

      statusError(429),
      statusError(500),
      Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' }),
    ],
    document: [statusError(409)],
  }),
  (client) => {
    const store = DocumentCouchdb.create('failing')
      .configure({ url: 'http://127.0.0.1:1', database: 'x' })
      .attach();
    // Open, on the client that fails.
    Object.assign(store, { _server: client });
    return store.collection('orders');
  },
);

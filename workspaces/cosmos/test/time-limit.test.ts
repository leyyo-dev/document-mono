import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import {
  DocumentAuthenticationError,
  documents,
  DocumentTimeoutError,
  DocumentUnavailableError,
} from '@leyyo/document';
import { DocumentCosmos } from '@leyyo/document-cosmos';

/** The limit of every call here, and the most a call may take on a busy machine. */
const LIMIT_MS = 200;
const MOST_MS = 1500;

type Answer = (request: IncomingMessage, response: ServerResponse) => void;

const closers: (() => void)[] = [];

afterEach(() => {
  documents.$testReset();
  closers.splice(0).forEach((c) => {
    c();
  });
});

const json = (response: ServerResponse, status: number, body: unknown, headers = {}): void => {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
};

/** An account that answers its own read and leaves the rest to `answer`; counts those requests. */
async function account(
  answer: Answer,
  isAccountSilent = false,
  requestTimeout?: number,
): Promise<{ readonly store: DocumentCosmos; readonly requests: () => number }> {
  let requests = 0;
  let url = '';
  const server = createServer((request, response) => {
    if (request.url === '/' && !isAccountSilent) {
      const locations = [{ name: 'Local', databaseAccountEndpoint: url }];
      json(response, 200, {
        id: 'local',
        writableLocations: locations,
        readableLocations: locations,
        enableMultipleWriteLocations: false,
        userConsistencyPolicy: { defaultConsistencyLevel: 'Session' },
      });
      return;
    }
    requests++;
    answer(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  url = `http://127.0.0.1:${String(address.port)}/`;
  const store = DocumentCosmos.create('slow')
    .configure({ endpoint: url, key: 'a2V5', database: 'x', requestTimeoutMs: LIMIT_MS })
    .native(
      requestTimeout === undefined ? {} : { client: { connectionPolicy: { requestTimeout } } },
    )
    .attach();
  closers.push(() => {
    void store.close();
    server.closeAllConnections();
    server.close();
  });
  return { store, requests: () => requests };
}

/** The error of a call, which must come within the limit. */
async function failed(call: Promise<unknown>): Promise<unknown> {
  const start = performance.now();
  const error = await testTool.rejectionOf(call);
  const tookMs = performance.now() - start;
  assert.ok(tookMs < MOST_MS, `took ${String(Math.round(tookMs))} ms`);
  return error;
}

const silent: Answer = () => undefined;

describe('requestTimeoutMs bounds a whole call', () => {
  test('[document-t359] a server that stops answering: every call ends once, within the limit, and its retries stop', async () => {
    const { store, requests } = await account(silent);
    await store.connect();
    const items = store.collection('items');
    const reads = [
      () => items.get('a'),
      () => items.getMany(['a', 'b']),
      () => items.count(),
      () => items.find({ limit: 1 }),
    ];
    for (const read of reads) {
      const error = await failed(read());
      assert.ok(error instanceof DocumentTimeoutError, String(error));
      assert.equal(error.params['timeoutMs'], LIMIT_MS);
      assert.equal(error.params['isAmbiguous'], undefined);
    }
    // The first write of a container reads its partition key first, without the caller's options.
    const writes = [
      () => items.insert('a', { n: 1 }),
      () => items.upsert('a', { n: 1 }),
      () => items.remove('a'),
      () => items.increment('a', { delta: 1 }),
      () => store.transaction((tx) => tx.insert(items, 'a', { n: 1 })),
    ];
    for (const write of writes) {
      const error = await failed(write());
      assert.ok(error instanceof DocumentTimeoutError, String(error));
      assert.equal(error.params['isAmbiguous'], true);
    }
    // Nothing goes on asking behind the calls that were given up.
    const sent = requests();
    await testTool.settle(3 * LIMIT_MS);
    assert.equal(requests(), sent);
  }, 30_000);

  test('[document-t360] the wait the server asks for between two tries (429) counts too', async () => {
    const { store } = await account((_request, response) => {
      json(response, 429, { code: 429, message: 'busy' }, { 'x-ms-retry-after-ms': '5000' });
    });
    await store.connect();
    const error = await failed(store.collection('items').get('a'));
    assert.ok(error instanceof DocumentTimeoutError, String(error));
  }, 30_000);

  test('[document-t361] the open ends within the limit when the account does not answer', async () => {
    const { store } = await account(silent, true);
    const error = await failed(store.connect());
    assert.ok(error instanceof DocumentUnavailableError, String(error));
  }, 30_000);

  test('[document-t362] a smaller requestTimeout of .native(...) stays the limit of one request: a read is tried again within the limit, a write that timed out is ambiguous', async () => {
    let gets = 0;
    const { store } = await account(
      (request, response) => {
        if (request.method === 'GET' && request.url?.includes('/docs/') === true && ++gets === 3) {
          json(response, 200, { id: 'items:a', pk: '_', c: 'items', k: 'a', v: { n: 1 } });
        } else if (request.method === 'GET' && request.url?.includes('/docs/') !== true) {
          json(response, 200, { id: 'documents', partitionKey: { paths: ['/pk'], kind: 'Hash' } });
        }
      },
      false,
      50,
    );
    await store.connect();
    const items = store.collection('items');
    assert.deepEqual((await items.get('a'))?.value, { n: 1 });
    assert.equal(gets, 3);
    const error = await failed(items.remove('a'));
    assert.ok(error instanceof DocumentTimeoutError, String(error));
    assert.equal(error.params['isAmbiguous'], true);
  }, 30_000);
});

describe('refused credentials at open', () => {
  test('[document-t365] a refused key or grant is DocumentAuthenticationError, not a store that cannot be reached', async () => {
    for (const status of [401, 403]) {
      const { store } = await account((_request, response) => {
        json(response, status, { code: 'Unauthorized', message: 'refused' });
      }, true);
      const error = await testTool.rejectionOf(store.connect());
      assert.ok(error instanceof DocumentAuthenticationError, String(status));
      assert.equal(error.params['op'], 'connect');
      documents.$testReset();
    }
  });
});

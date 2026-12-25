import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  DocumentHost,
  DocumentQuotaError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { documentFailureSuite } from '@leyyo/document-testing';
import { couchbase } from '@leyyo/document-couchbase/sdk';

// The driver maps the SDK's errors once it loaded the SDK, on the first open of a store. A store
// that cannot open at a closed port loads it, in the sources and in the built package alike.
beforeAll(async () => {
  const closed = DocumentCouchbase.create('closed-port')
    .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
    .native({ timeouts: { bootstrapTimeout: 500 } })
    .attach();
  await assert.rejects(closed.connect(), DocumentUnavailableError);
  documents.$testReset();
}, 30_000);

afterEach(() => {
  documents.$testReset();
});

describe('error mapping', () => {
  const store = (): DocumentCouchbase =>
    DocumentCouchbase.create('mapping')
      .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
      .attach();

  test('[document-t128] timeouts are DocumentTimeoutError and leave the store up', () => {
    const db = store();
    for (const e of [
      new couchbase.TimeoutError(),
      new couchbase.UnambiguousTimeoutError(),
      new couchbase.AmbiguousTimeoutError(),
    ]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentTimeoutError, e.name);
      assert.ok(!(error instanceof ServiceUnavailableError), e.name);
    }
  });

  test('[document-t129] only an ambiguous timeout says that the write may have happened', () => {
    const db = store();
    const ambiguous = db.mapError(new couchbase.AmbiguousTimeoutError(), 'insert');
    const unambiguous = db.mapError(new couchbase.UnambiguousTimeoutError(), 'insert');
    assert.equal((ambiguous as DocumentTimeoutError).params['isAmbiguous'], true);
    assert.equal((unambiguous as DocumentTimeoutError).params['isAmbiguous'], undefined);
  });

  test('[document-t130] rate limits, quotas and a busy server are DocumentQuotaError', () => {
    const db = store();
    for (const e of [
      new couchbase.RateLimitedError(),
      new couchbase.QuotaLimitedError(),
      new couchbase.TemporaryFailureError(),
    ]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentQuotaError, e.name);
      assert.ok(!(error instanceof ServiceUnavailableError), e.name);
    }
  });

  test('[document-t131] a service that is not there and a cancelled request stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [
      new couchbase.ServiceNotAvailableError(),
      new couchbase.RequestCanceledError(),
    ]) {
      assert.ok(db.mapError(e, 'get') instanceof DocumentUnavailableError, e.name);
    }
  });
});

describe('a cluster that went away', () => {
  /** An open store on a cluster whose nodes answer the ping with these states, and its counts. */
  async function storeWith(
    kv: number[],
    query: number[],
  ): Promise<{ db: DocumentCouchbase; pings: unknown[] }> {
    const pings: unknown[] = [];
    const nodes = (states: number[]): { state: number }[] => states.map((state) => ({ state }));
    const lost = (): Promise<never> => Promise.reject(new couchbase.UnambiguousTimeoutError());
    const cluster = {
      bucket: () => ({
        name: 'x',
        scope: () => ({ name: '_default', collection: () => ({ get: lost }) }),
        ping: (options: unknown) => {
          pings.push(options);
          return Promise.resolve({ services: { kv: nodes(kv), query: nodes(query) } });
        },
      }),
      query: lost,
      close: () => Promise.resolve(),
    };
    vi.spyOn(couchbase, 'connect').mockResolvedValue(cluster as never);
    const db = DocumentCouchbase.create('away')
      .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
      .optional()
      .attach();
    await db.connect();
    return { db, pings };
  }
  const { Ok, Timeout, Error: Failed } = couchbase.PingState;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('[document-t371] ping reads the report of the nodes: a service without an answering node is DocumentUnavailableError, one node of several is not', async () => {
    const away = await storeWith([Timeout], [Timeout]);
    const error = await testTool.rejectionOf(away.db.ping());
    assert.ok(error instanceof DocumentUnavailableError, String(error));
    assert.deepEqual(error.params['services'], ['kv', 'query']);
    assert.deepEqual(away.pings, [
      {
        serviceTypes: [couchbase.ServiceType.KeyValue, couchbase.ServiceType.Query],
        timeout: 5000,
      },
    ]);
    documents.$testReset();
    const partly = await storeWith([Ok], [Failed]);
    await assert.rejects(partly.db.ping(), DocumentUnavailableError);
    documents.$testReset();
    await (await storeWith([Ok, Timeout], [Ok])).db.ping();
    documents.$testReset();
    // A cluster without a query service.
    await (await storeWith([Ok], [])).db.ping();
  });

  test('[document-t372] after a timeout the store looks for the cluster once: no node answers and an optional store is down; a busy one that answers stays up', async () => {
    config.load({ sources: [testTool.source({})] });
    try {
      for (const isAway of [true, false]) {
        const { db, pings } = await storeWith([isAway ? Timeout : Ok], [Timeout]);
        const host = new DocumentHost();
        await host.connect();
        const connection = connections.find('document', 'away');
        assert.ok(connection !== undefined);
        assert.equal(connection.isUp, true);
        pings.length = 0;
        const items = db.collection('items');
        await assert.rejects(items.get('a'), DocumentTimeoutError);
        await testTool.until(() => pings.length === 1 && connection.isUp !== isAway);
        if (isAway) {
          await assert.rejects(items.get('a'), DocumentUnavailableError);
        } else {
          await assert.rejects(items.get('a'), DocumentTimeoutError);
          await assert.rejects(items.find({}), DocumentTimeoutError);
        }
        assert.equal(pings.length, 1);
        await host.close();
        documents.$testReset();
        connections.$testReset();
      }
    } finally {
      config.$testReset();
    }
  });
});

documentFailureSuite(
  () => ({
    store: [
      new couchbase.UnambiguousTimeoutError(),
      new couchbase.ServiceNotAvailableError(),
      new couchbase.RateLimitedError(),
    ],
    document: [new couchbase.CasMismatchError()],
  }),
  (client) => {
    const store = DocumentCouchbase.create('failing')
      .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
      .attach();
    // Open, on the client that fails.
    Object.assign(store, { _connected: { cluster: client, bucket: client, scope: client } });
    return store.collection('orders');
  },
);

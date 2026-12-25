import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, DeveloperError, logger, Logger } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DOCUMENT_CLOSE_TIMEOUT_MS,
  DOCUMENT_READ_CONCURRENCY,
  DocumentHost,
  DocumentStoreError,
  DocumentUnavailableError,
  documents,
  type DocumentRecord,
} from '@leyyo/document';
import { DocumentMemory, MemoryCollection } from '@leyyo/document/testing';
import { GatedMemory, SlowMemory } from './flaky.ts';

afterEach(() => {
  documents.$testReset();
});

describe('setup and names', () => {
  test('[document-t88] checks the collection names', () => {
    const store = DocumentMemory.create('b').configure({}).attach();
    assert.equal(
      testTool.codeOf(() => store.collection('bad-name')),
      'leyyo.document.invalid-collection',
    );
  });

  test('[document-t89] an index needs a name and fields', async () => {
    const store = DocumentMemory.create('c').configure({}).attach();
    await store.connect();
    await assert.rejects(
      store.collection('items').ensureIndex({ name: 'ix', fields: [] }),
      DeveloperError,
    );
  });
});

describe('connect in flight', () => {
  test('[document-t90] a second connect while one runs waits for it; the driver opens one client', async () => {
    const store = GatedMemory.create().configure({}).attach() as GatedMemory;
    const first = store.connect();
    const second = store.connect();
    store.release();
    await Promise.all([first, second]);
    assert.equal(store.clients.length, 1);
    assert.equal(store.isConnected, true);
    await store.close();
  });

  test('[document-t91] a close during a connect closes the client that connect opened', async () => {
    const store = GatedMemory.create().configure({}).attach() as GatedMemory;
    const connecting = store.connect();
    const closing = store.close();
    store.release();
    await connecting;
    await closing;
    assert.equal(store.clients.length, 1);
    assert.equal(store.clients[0]?.isClosed, true);
    assert.equal(store.isConnected, false);
  });

  test('[document-t249] the signal of connect aborts the open: a client that opens anyway is closed, and the next connect opens anew', async () => {
    const store = GatedMemory.create().configure({}).attach() as GatedMemory;
    const controller = new AbortController();
    const connecting = store.connect(controller.signal);
    controller.abort(new Error('open timed out'));
    store.release();
    await assert.rejects(connecting, DocumentUnavailableError);
    assert.equal(store.clients.length, 1);
    await testTool.until(() => store.clients[0]?.isClosed === true);
    assert.equal(store.isConnected, false);
    await store.connect();
    assert.equal(store.clients.length, 2);
    assert.equal(store.isConnected, true);
    await store.close();
  });
});

describe('an aborted open', () => {
  test('[document-t381] fails at once, so the next connect opens again; the client that opens late is closed and the newer one is kept', async () => {
    const store = GatedMemory.create('aborted').configure({}).attach() as GatedMemory;
    const controller = new AbortController();
    const connecting = store.connect(controller.signal);
    controller.abort();
    // Nothing was released: the open is still on its way.
    const error = await Promise.race([
      testTool.rejectionOf(connecting),
      testTool.settle(200).then(() => 'still waiting'),
    ]);
    assert.ok(error instanceof DocumentUnavailableError, String(error));
    testMatch.like(error.params, { connection: 'aborted', op: 'connect', reason: 'aborted' });
    // Aborted before it begins: nothing is opened.
    await assert.rejects(store.connect(controller.signal), DocumentUnavailableError);
    assert.equal(store.clients.length, 1);
    store.letNextOpen();
    await store.connect(new AbortController().signal);
    store.release();
    await testTool.settle(20);
    testMatch.same(
      store.clients.map((c) => c.isClosed),
      [true, false],
    );
    assert.equal(store.isConnected, true);
    await store.close();
    assert.equal(store.clients[1]?.isClosed, true);
  });
});

describe('a connect while a slow close runs', () => {
  test('[document-t376] opens after it, and the hooks hear opened, closed, opened, closed', async () => {
    const told: string[] = [];
    documents.hook({
      opened: () => void told.push('opened'),
      closed: () => void told.push('closed'),
    });
    const store = SlowMemory.create('slow').configure({}).attach() as SlowMemory;
    await store.connect();
    const closing = store.close();
    // Given up while it waits: nothing opens, and it does not wait for the close.
    const controller = new AbortController();
    const given = store.connect(controller.signal);
    controller.abort();
    await assert.rejects(given, DocumentUnavailableError);
    const again = store.connect();
    await testTool.settle(5);
    assert.equal(store.opens, 1);
    store.release();
    await Promise.all([closing, again]);
    assert.equal(store.isConnected, true);
    assert.equal(store.opens, 2);
    await store.close();
    await testTool.settle(5);
    testMatch.same(told, ['opened', 'closed', 'opened', 'closed']);
  });

  test('[document-t379] a client the driver cannot keep is closed, and its error comes out', async () => {
    const store = SlowMemory.create('unkept').configure({}).attach() as SlowMemory;
    store.failKeep = true;
    await assert.rejects(store.connect(), DocumentStoreError);
    assert.equal(store.isConnected, false);
    assert.equal(store.closedClients, 1);
    store.failKeep = false;
    await store.connect();
    assert.equal(store.isConnected, true);
    store.release();
    await store.close();
  });
});

describe('a close that fails or never ends', () => {
  afterEach(() => {
    config.$testReset();
  });

  /** An open store whose next shut is `shut`. */
  const openedWith = async (name: string, shut: () => Promise<void>): Promise<GatedMemory> => {
    const store = GatedMemory.create(name).configure({}).attach() as GatedMemory;
    store.release();
    await store.connect();
    vi.spyOn(store as unknown as { shut(): Promise<void> }, 'shut').mockImplementationOnce(shut);
    return store;
  };

  test('[document-t389] a shut that throws in the call itself fails its close only: the next close closes the client', async () => {
    const store = await openedWith('throws', () => {
      throw new DocumentStoreError({ connection: 'throws', op: 'close' });
    });
    await assert.rejects(store.close(), DocumentStoreError);
    await store.close();
    assert.deepEqual(store.clients, [{ isClosed: true }]);
    await store.connect();
    await store.close();
    assert.equal(store.isConnected, false);
  });

  test('[document-t390] a connect behind a close that never ends fails after CONNECTIONS_OPEN_TIMEOUT_MS', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const store = await openedWith('stuck', () => new Promise<void>(() => undefined));
    void store.close();
    await testTool.settle(1);
    await assert.rejects(store.connect(), DocumentUnavailableError);
    assert.equal(store.clients.length, 1);
  });

  test('[document-t391] a caller that joins an open in flight waits no longer than its own signal; the open goes on', async () => {
    const store = GatedMemory.create('joined').configure({}).attach() as GatedMemory;
    const first = store.connect();
    await testTool.settle(1);
    await assert.rejects(store.connect(AbortSignal.timeout(20)), DocumentUnavailableError);
    await assert.rejects(store.connect(AbortSignal.abort()), DocumentUnavailableError);
    store.release();
    await first;
    assert.equal(store.isConnected, true);
    await store.close();
  });
});

describe('host', () => {
  test('[document-t92] a store that fails to close is logged as a warning; the others still close', async () => {
    const one = DocumentMemory.create('one').configure({}).attach();
    const two = DocumentMemory.create('two').configure({}).attach();
    const host = new DocumentHost();
    await host.connect();
    const broken = new DocumentStoreError({ connection: 'one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      await host.close();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(two.isConnected, false);
    testMatch.same(warn.mock.calls, [
      ['A document store failed to close', broken, { store: 'one' }],
    ]);
  });

  test('[document-t93] a store that never closes is given up after the close budget, 8 s by default, and named once', async () => {
    assert.equal(DOCUMENT_CLOSE_TIMEOUT_MS, 8000);
    const stuck = DocumentMemory.create('stuck').configure({}).attach();
    const other = DocumentMemory.create('other').configure({}).attach();
    const host = new DocumentHost();
    await host.connect();
    vi.spyOn(stuck, 'close').mockReturnValue(new Promise(() => undefined));
    const lines = logger.$testCapture();
    try {
      const startedAt = Date.now();
      await host.close(50);
      assert.ok(Date.now() - startedAt < 1000);
      assert.equal(other.isConnected, false);
      testMatch.same(
        lines
          .filter((l) => l.message.startsWith('A document store did not close in time'))
          .map((l) => l.fields),
        [{ store: 'stuck', timeoutMs: 50 }],
      );
    } finally {
      logger.$testReset();
      vi.restoreAllMocks();
    }
  });

  test('[document-t204] the HookCall of the lifecycle gives the close its budget, never NaN', async () => {
    const stuck = DocumentMemory.create('stuck').configure({}).attach();
    DocumentMemory.create('other').configure({}).attach();
    const host = new DocumentHost();
    await host.connect();
    vi.spyOn(stuck, 'close').mockReturnValue(new Promise(() => undefined));
    const lines = logger.$testCapture();
    try {
      const startedAt = Date.now();
      await host.close({ stage: 'shutdown', signal: new AbortController().signal, timeoutMs: 50 });
      assert.ok(Date.now() - startedAt < 1000);
      testMatch.same(
        lines
          .filter((l) => l.message.startsWith('A document store did not close in time'))
          .map((l) => l.fields),
        [{ store: 'stuck', timeoutMs: 50 }],
      );
    } finally {
      logger.$testReset();
      vi.restoreAllMocks();
    }
  });
});

/** A memory collection that reads many keys one by one, as Couchbase and Cosmos DB do. */
class EachCollection extends MemoryCollection {
  running = 0;
  most = 0;

  protected override async readMany(
    keys: readonly string[],
  ): Promise<(DocumentRecord | undefined)[]> {
    return this.readEach(keys, async (k) => {
      this.running++;
      this.most = Math.max(this.most, this.running);
      await testTool.settle(1);
      this.running--;
      if (k === 'fail') {
        throw new DocumentStoreError({ connection: 'each', op: 'getMany' });
      }
      return this.readOne(k);
    });
  }
}

describe('reads of many keys', () => {
  test('[document-t94] reads at most DOCUMENT_READ_CONCURRENCY keys at once, in the order of the keys', async () => {
    const store = DocumentMemory.create('each').configure({}).attach();
    await store.connect();
    const items = new EachCollection(store, 'items');
    await items.insert('k3', { n: 3 });
    const keys = Array.from({ length: 100 }, (_, index) => `k${String(index)}`);
    const found = await items.getMany(keys);
    assert.equal(found.length, 100);
    assert.equal(found[3]?.value['n'], 3);
    assert.equal(found[4], undefined);
    assert.equal(items.most, DOCUMENT_READ_CONCURRENCY);
    await assert.rejects(items.getMany(['k1', 'fail', 'k2']), DocumentStoreError);
    await store.close();
  });
});

describe('settings out of range', () => {
  test('[document-t95] a time outside 0..2147483647 ms or a negative size in the options is refused at attach', () => {
    for (const own of [
      { pingTimeoutMs: -1 },
      { pingTimeoutMs: 2_147_483_648 },
      { pingTimeoutMs: Number.NaN },
      { maxBytes: -1 },
    ]) {
      const options: object = { ...own };
      assert.throws(
        () => DocumentMemory.create('bad').configure(options).attach(),
        testMatch.error({ code: 'leyyo.document.invalid-options' }),
        JSON.stringify(own),
      );
      documents.$testReset();
    }
    assert.ok(DocumentMemory.create('edge').configure({ scanLimit: 0 }).attach());
  });
});

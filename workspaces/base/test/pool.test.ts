import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, logger } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DOCUMENT_READ_CONCURRENCY,
  DocumentHost,
  DocumentStoreError,
  documents,
  type DocumentRecord,
} from '@leyyo/document';
import { DocumentMemory, MemoryCollection } from '@leyyo/document/testing';
import { GatedMemory } from './flaky.ts';

afterEach(() => {
  documents.$testReset();
});

describe('[3.2] setup and names', () => {
  test('[3.2.2] checks the collection names', () => {
    const store = DocumentMemory.create('b').configure({}).attach();
    assert.equal(
      testTool.codeOf(() => store.collection('bad-name')),
      'leyyo.document.invalid-collection',
    );
  });

  test('[3.2.3] an index needs a name and fields', async () => {
    const store = DocumentMemory.create('c').configure({}).attach();
    await store.connect();
    await assert.rejects(
      store.collection('items').ensureIndex({ name: 'ix', fields: [] }),
      DeveloperError,
    );
  });
});

describe('[3.3] connect in flight', () => {
  test('[3.3.1] a second connect while one runs waits for it; the driver opens one client', async () => {
    const store = GatedMemory.create().configure({}).attach() as GatedMemory;
    const first = store.connect();
    const second = store.connect();
    store.release();
    await Promise.all([first, second]);
    assert.equal(store.clients.length, 1);
    assert.equal(store.isConnected, true);
    await store.close();
  });

  test('[3.3.2] a close during a connect closes the client that connect opened', async () => {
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
});

describe('[3.4] host', () => {
  test('[3.4.1] a store that fails to close is logged as a warning; the others still close', async () => {
    const one = DocumentMemory.create('one').configure({}).attach();
    const two = DocumentMemory.create('two').configure({}).attach();
    const host = new DocumentHost();
    await host.connect();
    const broken = new DocumentStoreError({ store: 'one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const warn = vi.fn();
    vi.spyOn(logger, 'named').mockReturnValue({ warn } as unknown as ReturnType<
      typeof logger.named
    >);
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
        throw new DocumentStoreError({ store: 'each', op: 'getMany' });
      }
      return this.readOne(k);
    });
  }
}

describe('[3.5] reads of many keys', () => {
  test('[3.5.1] reads at most DOCUMENT_READ_CONCURRENCY keys at once, in the order of the keys', async () => {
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

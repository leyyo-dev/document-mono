import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { DocumentHost, documents, DocumentUnavailableError } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import { FlakyMemory, GatedMemory } from './flaky.ts';

afterEach(() => {
  connections.$testReset();
  documents.$testReset();
  config.$testReset();
});

/** Starts a host over the attached stores and closes it when the test ends. */
const start = async (): Promise<DocumentHost> => {
  const host = new DocumentHost();
  onTestFinished(() => host.close());
  await host.connect();
  return host;
};

describe('when a document store opens (dsr.3.8)', () => {
  test('[document-t208] a store opens on its first call, concurrent first calls share one open, connect() goes through its state; its options are read at start', async () => {
    config.load({ sources: [testTool.source()] });
    // Memory stores open at start by default; this one waits for its first call.
    const store = GatedMemory.create('gated').configure({ eager: false }).attach() as GatedMemory;
    assert.equal(store.direction, 'outbound');
    const options = vi.spyOn(store.$leyyo, 'options');
    await start();
    // Read at start, but not opened: no client made.
    assert.ok(options.mock.calls.length > 0);
    assert.equal(store.clients.length, 0);
    assert.equal(store.isConnected, false);
    assert.equal(connections.find('document', 'gated')?.isIdle, true);
    const first = store.collection('items').insert('a', { n: 1 });
    const second = store.collection('items').get('a');
    store.release();
    await Promise.all([first, second]);
    assert.equal(store.clients.length, 1);
    assert.equal(store.isConnected, true);
    assert.equal(connections.find('document', 'gated')?.isIdle, false);
    assert.equal((await store.collection('items').get('a'))?.value['n'], 1);

    // connect() of a store left for its first call opens it through its state too, so its health
    // check pings it from then on.
    const other = DocumentMemory.create('other').configure({ eager: false }).attach();
    await new DocumentHost().connect();
    assert.equal(connections.find('document', 'other')?.isIdle, true);
    await other.connect();
    assert.equal(other.isConnected, true);
    assert.equal(connections.find('document', 'other')?.isIdle, false);

    // A required store whose first open fails rethrows its error; its next call tries again.
    const flaky = FlakyMemory.create('flaky').configure({ eager: false }).attach() as FlakyMemory;
    flaky.failOpen = true;
    await new DocumentHost().connect();
    await assert.rejects(flaky.collection('items').get('a'), DocumentUnavailableError);
    flaky.failOpen = false;
    assert.equal(await flaky.collection('items').get('a'), undefined);
    assert.equal(flaky.isConnected, true);
  });

  test('[document-t209] eager, DOCUMENT_EAGER (it wins) and the memory store (eager by default) open at start; the memory native is not-open while closed; nothing inbound mounts on a store', async () => {
    config.load({ sources: [testTool.source()] });
    const own = GatedMemory.create('own').configure({ eager: true }).attach() as GatedMemory;
    own.release();
    const lazy = GatedMemory.create('lazy').configure({ eager: false }).attach();
    const memory = DocumentMemory.create('memory').configure({}).attach();
    const memoryLazy = DocumentMemory.create('memory-lazy').configure({ eager: false }).attach();
    await start();
    assert.equal(own.isConnected, true);
    assert.equal(lazy.isConnected, false);
    assert.equal(memory.isConnected, true);
    assert.ok(memory.native instanceof Map);
    assert.equal(memoryLazy.isConnected, false);
    assert.equal(
      testTool.codeOf(() => memoryLazy.native),
      'leyyo.document.not-open',
    );
    await memory.close();
    assert.equal(
      testTool.codeOf(() => memory.native),
      'leyyo.document.not-open',
    );
    const inbound = testTool.codeOf(() =>
      connections.find('document', 'memory-lazy')?.use('OrderListener', 'inbound'),
    );
    assert.equal(inbound, 'leyyo.core.connections.inbound-on-outbound');

    // DOCUMENT_EAGER=true opens every store, also one that says eager: false.
    connections.$testReset();
    documents.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ DOCUMENT_EAGER: 'true' })] });
    const forced = DocumentMemory.create('forced').configure({ eager: false }).attach();
    await start();
    assert.equal(forced.isConnected, true);

    // DOCUMENT_EAGER=false leaves every one for its first call, the memory store too.
    connections.$testReset();
    documents.$testReset();
    config.$testReset();
    config.load({ sources: [testTool.source({ DOCUMENT_EAGER: 'false' })] });
    const held = DocumentMemory.create('held').configure({ eager: true }).attach();
    const heldMemory = DocumentMemory.create('held-memory').configure({}).attach();
    await start();
    assert.equal(held.isConnected, false);
    assert.equal(heldMemory.isConnected, false);
    assert.equal(await held.collection('items').get('a'), undefined);
    assert.equal(held.isConnected, true);
  });
});

import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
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

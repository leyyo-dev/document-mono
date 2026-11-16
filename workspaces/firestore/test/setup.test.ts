import { createServer, type Socket } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { config, DeveloperError, registry, Sealed } from '@leyyo/core';
import { DocumentAuthenticationError, documents, DocumentUnavailableError } from '@leyyo/document';
import { DocumentFirestore, DocumentFirestoreConfig, firestore } from '@leyyo/document-firestore';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  test('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentFirestore.create('early').configure({}).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[3.1.2] re-exports the SDK and reports its capabilities', () => {
    assert.equal(typeof firestore.Firestore, 'function');
    testMatch.same(DocumentFirestore.create('caps').configure({}).attach().capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[3.1.3] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentFirestoreConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['projectId', 'databaseId', 'emulatorHost']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
    assert.equal(isSealed('pingTimeoutMs'), false);
  });

  test('[3.1.4] opening on a server that never answers fails after pingTimeoutMs', async () => {
    const sockets: Socket[] = [];
    const silent = createServer((socket) => {
      sockets.push(socket);
    });
    await new Promise<void>((resolve) => {
      silent.listen(0, '127.0.0.1', resolve);
    });
    const { port } = silent.address() as { port: number };
    try {
      const store = DocumentFirestore.create('silent')
        .configure({
          projectId: 'p',
          emulatorHost: `127.0.0.1:${String(port)}`,
          pingTimeoutMs: 200,
        })
        .attach();
      const startedAt = Date.now();
      const error = await store.connect().then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof DocumentUnavailableError);
      testMatch.like(error.params, { op: 'connect' });
      assert.ok(Date.now() - startedAt < 5_000);
    } finally {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        silent.close(() => {
          resolve();
        });
      });
    }
  });

  test('[3.1.5] refused credentials or a refused grant at connect are DocumentAuthenticationError, never an unreachable store', async () => {
    // UNAUTHENTICATED, PERMISSION_DENIED, as the SDK puts them in `code`.
    for (const code of [16, 7]) {
      const refused = Object.assign(new Error(`${String(code)} refused`), { code });
      const doc = vi
        .spyOn(firestore.Firestore.prototype, 'doc')
        .mockReturnValue({ get: () => Promise.reject(refused) } as never);
      try {
        const store = DocumentFirestore.create(`refused-${String(code)}`)
          .configure({ projectId: 'p', emulatorHost: '127.0.0.1:1' })
          .attach();
        const error = await store.connect().then(
          () => undefined,
          (e: unknown) => e,
        );
        assert.ok(error instanceof DocumentAuthenticationError, String(code));
        assert.ok(!(error instanceof DocumentUnavailableError), String(code));
        testMatch.like(error.params, { op: 'connect' });
        assert.equal(store.isConnected, false);
      } finally {
        doc.mockRestore();
      }
    }
  });
});

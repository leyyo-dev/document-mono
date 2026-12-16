import { createServer, type Socket } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  backgroundWork,
  config,
  DeveloperError,
  envSource,
  registry,
  Sealed,
  ServiceUnavailableError,
} from '@leyyo/core';
import {
  DocumentAuthenticationError,
  documents,
  DocumentTimeoutError,
  DocumentUnavailableError,
} from '@leyyo/document';
import { gcpCredentials } from '@leyyo/cloud-gcp';
import * as driver from '@leyyo/document-firestore';
import {
  DOCUMENT_FIRESTORE_CONFIG,
  DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentFirestore,
  DocumentFirestoreConfig,
} from '@leyyo/document-firestore';
import { firestore } from '@leyyo/document-firestore/sdk';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('setup without a server', () => {
  test('[document-t163] the client does not exist before connecting', async () => {
    const store = DocumentFirestore.create('early').configure({}).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[document-t164] re-exports the SDK from /sdk only and reports its capabilities', () => {
    assert.equal(typeof firestore.Firestore, 'function');
    assert.equal('firestore' in driver, false);
    testMatch.same(DocumentFirestore.create('caps').configure({}).attach().capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[document-t165] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentFirestoreConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['projectId', 'databaseId', 'emulatorHost', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('credentialsJson'), true);
    assert.equal(isSealed('impersonateServiceAccount'), true);
    assert.equal(isSealed('scanLimit'), false);
    assert.equal(isSealed('pingTimeoutMs'), false);
    assert.equal(isSealed('requestTimeoutMs'), false);
  });

  test('[document-t166] opening on a server that never answers fails after pingTimeoutMs', async () => {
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

  test('[document-t219] the terminate of a client whose connect failed is deferred work the stop waits for', async () => {
    // A terminate an earlier test left (a server that never answered) is not this test's.
    backgroundWork.$testReset();
    const refused = Object.assign(new Error('14 unavailable'), { code: 14 });
    const doc = vi
      .spyOn(firestore.Firestore.prototype, 'doc')
      .mockReturnValue({ get: () => Promise.reject(refused) } as never);
    let release!: () => void;
    const terminated = new Promise<void>((resolve) => {
      release = resolve;
    });
    const terminate = vi
      .spyOn(firestore.Firestore.prototype, 'terminate')
      .mockReturnValue(terminated);
    try {
      const store = DocumentFirestore.create('terminated')
        .configure({ projectId: 'p', emulatorHost: '127.0.0.1:1' })
        .attach();
      await assert.rejects(store.connect(), DocumentUnavailableError);
      // One client per try of the connect, each terminated in the background.
      assert.ok(terminate.mock.calls.length > 0);
      assert.equal(backgroundWork.pending, terminate.mock.calls.length);
      release();
      await backgroundWork.settle();
      assert.equal(backgroundWork.pending, 0);
    } finally {
      doc.mockRestore();
      terminate.mockRestore();
    }
  });

  test('[document-t167] refused credentials or a refused grant at connect are DocumentAuthenticationError, never an unreachable store', async () => {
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

  test('[document-t168] the credential fields of @leyyo/cloud-gcp are read under DOCUMENT_FIRESTORE_*', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'velo');
    vi.stubEnv(
      'DOCUMENT_FIRESTORE_IMPERSONATE_SERVICE_ACCOUNT',
      'store@velo.iam.gserviceaccount.com',
    );
    const store = DocumentFirestore.create().configure(DOCUMENT_FIRESTORE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    testMatch.like(store.$leyyo.options(), {
      projectId: 'velo',
      impersonateServiceAccount: 'store@velo.iam.gserviceaccount.com',
    });
  });

  test('[document-t169] the authClient of @leyyo/cloud-gcp only with a source, never over .native(...) or on the emulator', async () => {
    const auth = { fake: 'auth' };
    const authOf = vi.spyOn(gcpCredentials, 'authOf').mockResolvedValue(auth as never);
    vi.spyOn(firestore.Firestore.prototype, 'doc').mockReturnValue({
      get: () => Promise.resolve({}),
    } as never);
    const json = JSON.stringify({ type: 'service_account' });
    const withSource = DocumentFirestore.create('with-source')
      .configure({ projectId: 'p', credentialsJson: json })
      .attach();
    await withSource.connect();
    assert.equal(withSource.settings['authClient'], auth);
    const without = DocumentFirestore.create('without').configure({ projectId: 'p' }).attach();
    await without.connect();
    assert.equal(without.settings['authClient'], undefined);
    const native = DocumentFirestore.create('native')
      .configure({ projectId: 'p', credentialsJson: json })
      .native({ keyFilename: '/keys/own.json' })
      .attach();
    await native.connect();
    assert.equal(native.settings['authClient'], undefined);
    const emulator = DocumentFirestore.create('emulator')
      .configure({ projectId: 'p', credentialsJson: json, emulatorHost: '127.0.0.1:1' })
      .attach();
    await emulator.connect();
    assert.equal(emulator.settings['authClient'], undefined);
    assert.equal(authOf.mock.calls.length, 1);
    for (const store of [withSource, without, native, emulator]) {
      await store.close();
    }
  });

  test('[document-t170] a credentials JSON that is not an object fails at connect', async () => {
    const store = DocumentFirestore.create('bad-json')
      .configure({ projectId: 'p', credentialsJson: '{"private_key": ' })
      .attach();
    const error = await store.connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.cloud.gcp.invalid-credentials');
  });

  test('[document-t200] a call of a collection without an answer fails after requestTimeoutMs, a write as ambiguous, and the store stays up', async () => {
    assert.equal(DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS, 60_000);
    config.load({ sources: [testTool.source({})] });
    assert.equal(config.get(DocumentFirestoreConfig).requestTimeoutMs, 60_000);
    config.$testReset();
    config.load({ sources: [testTool.source({ DOCUMENT_FIRESTORE_REQUEST_TIMEOUT_MS: '150' })] });
    assert.equal(config.get(DocumentFirestoreConfig).requestTimeoutMs, 150);
    vi.spyOn(firestore.Firestore.prototype, 'doc').mockReturnValue({
      get: () => Promise.resolve({}),
    } as never);
    const never = (): Promise<never> => new Promise<never>(() => undefined);
    vi.spyOn(firestore.CollectionReference.prototype, 'doc').mockReturnValue({
      get: never,
      create: never,
    } as never);
    const store = DocumentFirestore.create('lost')
      .configure({ projectId: 'p', requestTimeoutMs: 150 })
      .attach();
    await store.connect();
    const startedAt = Date.now();
    const read = await testTool.rejectionOf(() => store.collection('items').get('a'));
    assert.ok(read instanceof DocumentTimeoutError);
    assert.ok(!(read instanceof ServiceUnavailableError));
    testMatch.like(read.params, {
      connection: 'lost',
      driver: 'firestore',
      collection: 'items',
      op: 'get',
      key: 'a',
    });
    assert.equal(read.params['isAmbiguous'], undefined);
    const write = await testTool.rejectionOf(() => store.collection('items').insert('a', {}));
    assert.ok(write instanceof DocumentTimeoutError);
    assert.equal(write.params['isAmbiguous'], true);
    assert.ok(Date.now() - startedAt < 2_000);
    assert.equal(store.isConnected, true);
    await store.close();
  });
});

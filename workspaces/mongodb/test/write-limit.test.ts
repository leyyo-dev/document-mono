import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentTimeoutError, DocumentUnavailableError } from '@leyyo/document';
import { DOCUMENT_MONGODB_CONFIG, DocumentMongodb } from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';
import { vitestKit } from '@leyyo/test/vitest';

const OPTIONS = { url: 'mongodb://127.0.0.1:1', database: 'x' };

afterEach(() => {
  vi.restoreAllMocks();
  documents.$testReset();
  config.$testReset();
});

/** A call that never ends. */
const never = (): Promise<never> => new Promise(() => undefined);

describe('the limits of a whole call', () => {
  test('[document-t366] a write the driver never ends fails at writeTimeoutMs with isAmbiguous; a read at its own limit, without it', async () => {
    const proto = mongodb.Collection.prototype;
    vi.spyOn(mongodb.MongoClient.prototype, 'connect').mockImplementation(function (
      this: InstanceType<typeof mongodb.MongoClient>,
    ) {
      return Promise.resolve(this);
    });
    vi.spyOn(proto, 'insertOne').mockImplementation(never);
    vi.spyOn(proto, 'replaceOne').mockImplementation(never);
    vi.spyOn(proto, 'updateOne').mockImplementation(never);
    vi.spyOn(proto, 'deleteOne').mockImplementation(never);
    vi.spyOn(proto, 'findOneAndUpdate').mockImplementation(never);
    vi.spyOn(proto, 'findOne').mockImplementation(never);
    const store = DocumentMongodb.create('silent')
      .configure({ ...OPTIONS, writeTimeoutMs: 50, queryTimeoutMs: 50 })
      .attach();
    await store.connect();
    const items = store.collection('items');
    for (const write of [
      () => items.insert('k', { a: 1 }),
      () => items.replace('k', { a: 1 }),
      () => items.upsert('k', { a: 1 }),
      () => items.patch('k', { set: { a: 1 } }),
      () => items.remove('k'),
      () => items.increment('k'),
    ]) {
      const error = await testTool.rejectionOf(write());
      assert.ok(error instanceof DocumentTimeoutError, write.toString());
      testMatch.like(error.params, { timeoutMs: 50, isAmbiguous: true });
    }
    const read = await testTool.rejectionOf(items.get('k'));
    assert.ok(read instanceof DocumentTimeoutError);
    assert.equal(read.params['isAmbiguous'], undefined);
  });

  test('[document-t367] connecting waits 20 s for a server and 10 s for a socket unless told otherwise, below the limit of an open, and says why it failed', async () => {
    let given: Record<string, unknown> = {};
    vi.spyOn(mongodb.MongoClient.prototype, 'connect').mockImplementation(function (
      this: InstanceType<typeof mongodb.MongoClient>,
    ) {
      given = this.options;
      return Promise.resolve(this);
    });
    await DocumentMongodb.create('defaults').configure(OPTIONS).attach().connect();
    testMatch.like(given, { serverSelectionTimeoutMS: 20_000, connectTimeoutMS: 10_000 });
    await DocumentMongodb.create('native')
      .configure(OPTIONS)
      .native({ serverSelectionTimeoutMS: 7000 })
      .attach()
      .connect();
    testMatch.like(given, { serverSelectionTimeoutMS: 7000, connectTimeoutMS: 10_000 });
    vi.restoreAllMocks();
    const closed = DocumentMongodb.create('closed')
      .configure({ ...OPTIONS, serverSelectionTimeoutMs: 100 })
      .attach();
    const started = Date.now();
    const error = await testTool.rejectionOf(closed.connect());
    assert.ok(error instanceof DocumentUnavailableError);
    assert.match(error.stack ?? '', /ECONNREFUSED/);
    assert.ok(Date.now() - started < 3000);
  });

  /** The options the client of the store is made with. */
  const givenTo = async (store: DocumentMongodb): Promise<Record<string, unknown>> => {
    vi.spyOn(mongodb.MongoClient.prototype, 'connect').mockImplementation(function (
      this: InstanceType<typeof mongodb.MongoClient>,
    ) {
      return Promise.resolve(this);
    });
    await store.connect();
    return { ...store.native.options };
  };

  test('[document-t382] a limit in the URL wins over the default, whatever its case; the options and .native(...) win over the URL', async () => {
    const url =
      'mongodb://127.0.0.1:1,127.0.0.1:2/?serverSelectionTimeoutMS=5000&connecttimeoutms=2000&socketTimeoutMS=3000&waitQueueTimeoutMS=400';
    const inUrl = {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 2000,
      socketTimeoutMS: 3000,
      waitQueueTimeoutMS: 400,
    };
    const byUrl = DocumentMongodb.create('url').configure({ url, database: 'x' }).attach();
    testMatch.like(await givenTo(byUrl), inUrl);
    const byAll = DocumentMongodb.create('all')
      .configure({ url, database: 'x', connectTimeoutMs: 100 })
      .native({ serverSelectionTimeoutMS: 7000 })
      .attach();
    testMatch.like(await givenTo(byAll), {
      ...inUrl,
      connectTimeoutMS: 100,
      serverSelectionTimeoutMS: 7000,
    });
  });

  test('[document-t383] with the config, a limit of .native(...) wins over the default, a key of the config over both', async () => {
    const keys = { DOCUMENT_MONGODB_URL: OPTIONS.url, DOCUMENT_MONGODB_DATABASE: 'x' };
    config.load({
      sources: [testTool.source({ ...keys, DOCUMENT_MONGODB_ACQUIRE_TIMEOUT_MS: '50' })],
    });
    const store = DocumentMongodb.create()
      .configure(DOCUMENT_MONGODB_CONFIG)
      .native({
        serverSelectionTimeoutMS: 7000,
        connectTimeoutMS: 3000,
        socketTimeoutMS: 1000,
        waitQueueTimeoutMS: 100,
      })
      .attach();
    testMatch.like(await givenTo(store), {
      serverSelectionTimeoutMS: 7000,
      connectTimeoutMS: 3000,
      socketTimeoutMS: 1000,
      waitQueueTimeoutMS: 50,
    });
  });

  test('[document-t384] a commit nobody answered says it may have happened, on a timeout and on a lost connection; a failure before it does not', async () => {
    const store = DocumentMongodb.create('commit').configure(OPTIONS).attach();
    await givenTo(store);
    const failsWith = async (failure: Error): Promise<unknown> => {
      vi.spyOn(mongodb.MongoClient.prototype, 'startSession').mockReturnValue({
        withTransaction: async (work: () => Promise<unknown>) => {
          await work();
          throw failure;
        },
        endSession: () => Promise.resolve(),
      } as never);
      return testTool.rejectionOf(store.transaction(() => Promise.resolve(1)));
    };
    const labelled = <E extends InstanceType<typeof mongodb.MongoError>>(e: E): E => {
      e.addErrorLabel('UnknownTransactionCommitResult');
      return e;
    };
    const late = await failsWith(labelled(new mongodb.MongoNetworkTimeoutError('timed out', {})));
    assert.ok(late instanceof DocumentTimeoutError);
    assert.equal(late.params['isAmbiguous'], true);
    const lost = await failsWith(labelled(new mongodb.MongoNetworkError('closed', {})));
    assert.ok(lost instanceof DocumentUnavailableError);
    assert.equal(lost.params['isAmbiguous'], true);
    const early = await failsWith(new mongodb.MongoNetworkTimeoutError('timed out', {}));
    assert.ok(early instanceof DocumentTimeoutError);
    assert.equal(early.params['isAmbiguous'], undefined);
  });

  test('[document-t378] an open that is aborted ends at once against a server that never answers', async () => {
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => undefined);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address !== null && typeof address === 'object');
    const store = DocumentMongodb.create('silent-open')
      .configure({ url: `mongodb://127.0.0.1:${String(address.port)}`, database: 'x' })
      .attach();
    try {
      const startedAt = performance.now();
      const error = await testTool.rejectionOf(store.connect(AbortSignal.timeout(100)));
      assert.ok(error instanceof DocumentUnavailableError, String(error));
      assert.ok(performance.now() - startedAt < 2000);
    } finally {
      sockets.forEach((s) => s.destroy());
      server.close();
      await store.close();
    }
  });
});

const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];

/**
 * A server between the driver and MongoDB that holds back every request naming `command` for
 * `holdMs`; the rest, the heartbeats included, passes.
 */
async function holding(
  target: URL,
  command: string,
  holdMs: number,
): Promise<{ readonly url: string; readonly held: () => number; readonly close: () => void }> {
  const sockets = new Set<Socket>();
  let held = 0;
  const server = createServer((client) => {
    const upstream = connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
    }
    upstream.pipe(client);
    client.on('data', (data) => {
      if (!data.includes(`${command}\0`)) {
        upstream.write(data);
        return;
      }
      held++;
      setTimeout(() => {
        upstream.write(data);
      }, holdMs);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return {
    url: `mongodb://127.0.0.1:${String(address.port)}/?directConnection=true`,
    held: () => held,
    close: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}

describe.skipIf(url === undefined)('a write on a real server that is slow to take it', () => {
  vitestKit.useRealRun({
    package: '@leyyo/document-mongodb',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  const database = env['database'] ?? 'leyyo_test';

  test('[document-t368] an insert ends once, at writeTimeoutMs and not after two waits of the socket, and says it may have happened: the document is there', async () => {
    const proxy = await holding(new URL(url ?? ''), 'insert', 1200);
    const name = `write_limit_${String(process.pid)}`;
    const slow = DocumentMongodb.create('slow')
      .configure({ url: proxy.url, database, socketTimeoutMs: 700, writeTimeoutMs: 1000 })
      .attach();
    const direct = DocumentMongodb.create('direct')
      .configure({ url: url ?? '', database })
      .attach();
    await direct.connect();
    await slow.connect();
    try {
      const started = performance.now();
      const error = await testTool.rejectionOf(slow.collection(name).insert('k', { a: 1 }));
      const tookMs = performance.now() - started;
      assert.ok(error instanceof DocumentTimeoutError, String(error));
      assert.equal(error.params['isAmbiguous'], true);
      assert.ok(tookMs < 1300, String(tookMs));
      await testTool.until(() => direct.collection(name).exists('k'), { timeoutMs: 3000 });
    } finally {
      await direct.collection(name).native.drop();
      await slow.close();
      await direct.close();
      proxy.close();
    }
  });
});

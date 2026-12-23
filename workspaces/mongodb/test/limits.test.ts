import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  asl,
  callDeadline,
  config,
  registry,
  Sealed,
  UnprocessableContentError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DocumentRegexLimitError,
  DocumentTimeoutError,
  documents,
  type DocumentCondition,
} from '@leyyo/document';
import { DocumentMongodb, DocumentMongodbConfig } from '@leyyo/document-mongodb';
import { mongodb } from '@leyyo/document-mongodb/sdk';
import { vitestKit } from '@leyyo/test/vitest';

/** Options that are never used to reach a server. */
const OPTIONS = { url: 'mongodb://127.0.0.1:1', database: 'x' };

/** The options each query of the driver sent, by the method of the driver's collection. */
type Sent = Record<'find' | 'countDocuments' | 'aggregate', (number | undefined)[]>;

/**
 * A store whose client never connects and whose collection answers every query with nothing; it
 * records the `maxTimeMS` each query sent.
 */
async function fakeStore(
  name: string,
  own: { socketTimeoutMs?: number; queryTimeoutMs?: number },
): Promise<{ store: DocumentMongodb; sent: Sent }> {
  const sent: Sent = { find: [], countDocuments: [], aggregate: [] };
  const proto = mongodb.Collection.prototype;
  const cursor = { toArray: () => Promise.resolve([]) };
  vi.spyOn(mongodb.MongoClient.prototype, 'connect').mockImplementation(function (
    this: InstanceType<typeof mongodb.MongoClient>,
  ) {
    return Promise.resolve(this);
  });
  vi.spyOn(proto, 'find').mockImplementation((_filter, options) => {
    sent.find.push(options?.maxTimeMS);
    return cursor as unknown as ReturnType<typeof proto.find>;
  });
  vi.spyOn(proto, 'countDocuments').mockImplementation((_filter, options) => {
    sent.countDocuments.push(options?.maxTimeMS);
    return Promise.resolve(1);
  });
  vi.spyOn(proto, 'aggregate').mockImplementation((_pipeline, options) => {
    sent.aggregate.push(options?.maxTimeMS);
    return cursor as unknown as ReturnType<typeof proto.aggregate>;
  });
  const store = DocumentMongodb.create(name)
    .configure({ ...OPTIONS, ...own })
    .attach();
  await store.connect();
  return { store, sent };
}

/** Runs every query path of a collection: find, count, aggregate (whole and grouped), getMany, exists. */
async function runQueries(store: DocumentMongodb): Promise<void> {
  const col = store.collection('items');
  await col.find({ where: [{ path: 'a', op: 'eq', values: [1] }] });
  await col.count([{ path: 'a', op: 'gt', values: [0] }]);
  await col.aggregate({ groupBy: [], values: [{ fn: 'count', as: 'n' }] });
  await col.aggregate({ groupBy: ['a'], values: [{ fn: 'count', as: 'n' }] });
  await col.getMany(['k1', 'k2']);
  await col.exists('k1');
}

afterEach(() => {
  vi.restoreAllMocks();
  documents.$testReset();
  config.$testReset();
});

describe('the server stops a query the caller gave up on', () => {
  test('[document-t180] every query carries maxTimeMS: the socket limit less 500 ms by default', async () => {
    const { store, sent } = await fakeStore('default', {});
    await runQueries(store);
    await store.close();
    testMatch.same(sent, {
      find: [299_500, 299_500],
      countDocuments: [299_500, 299_500],
      aggregate: [299_500, 299_500],
    });
  });

  test('[document-t181] queryTimeoutMs wins, a socket limit of 5 s or less is sent as it is, and 0 sends none', async () => {
    const sentOf = async (
      name: string,
      own: { socketTimeoutMs?: number; queryTimeoutMs?: number },
    ): Promise<Sent> => {
      const { store, sent } = await fakeStore(name, own);
      await runQueries(store);
      await store.close();
      vi.restoreAllMocks();
      return sent;
    };
    const all = (value: number | undefined): Sent => ({
      find: [value, value],
      countDocuments: [value, value],
      aggregate: [value, value],
    });
    testMatch.same(await sentOf('own', { queryTimeoutMs: 1234 }), all(1234));
    testMatch.same(await sentOf('short', { socketTimeoutMs: 2000 }), all(2000));
    testMatch.same(await sentOf('off', { queryTimeoutMs: 0 }), all(undefined));
    testMatch.same(await sentOf('no-socket', { socketTimeoutMs: 0 }), all(undefined));
  });

  test('[document-t182] DOCUMENT_MONGODB_QUERY_TIMEOUT_MS is read, missing by default, and not sealed', () => {
    config.load({
      sources: [
        testTool.source({
          DOCUMENT_MONGODB_URL: OPTIONS.url,
          DOCUMENT_MONGODB_DATABASE: 'x',
          DOCUMENT_MONGODB_QUERY_TIMEOUT_MS: '60000',
        }),
      ],
    });
    assert.equal(config.get(DocumentMongodbConfig).queryTimeoutMs, 60_000);
    config.$testReset();
    config.load({
      sources: [
        testTool.source({ DOCUMENT_MONGODB_URL: OPTIONS.url, DOCUMENT_MONGODB_DATABASE: 'x' }),
      ],
    });
    assert.equal(config.get(DocumentMongodbConfig).queryTimeoutMs, undefined);
    assert.equal(
      registry
        .decoratorsOf(DocumentMongodbConfig, { member: 'queryTimeoutMs' })
        .some((e) => e.def.isA(registry.get(Sealed))),
      false,
    );
  });

  test('[document-t183] a query the server stopped at its maxTimeMS is DocumentTimeoutError', () => {
    const store = DocumentMongodb.create('mapped').configure(OPTIONS).attach();
    const stopped = new mongodb.MongoServerError({
      code: 50,
      codeName: 'MaxTimeMSExpired',
      errmsg: 'operation exceeded time limit',
    });
    assert.ok(store.mapError(stopped, 'query') instanceof DocumentTimeoutError);
  });

  test('[document-t227] a query with a regular expression is stopped by the server once the call has no time left', async () => {
    const { store, sent } = await fakeStore('deadline', { queryTimeoutMs: 60_000 });
    const col = store.collection('items');
    const regex: DocumentCondition = {
      path: 's',
      op: 'matches',
      values: ['/^a/'],
      isRegexAllowed: true,
    };
    const plain: DocumentCondition = { path: 's', op: 'matches', values: ['a*'] };
    const run = async (where: DocumentCondition[]): Promise<void> => {
      await col.find({ where });
      await col.count(where);
      await col.aggregate({ where, groupBy: [], values: [{ fn: 'count', as: 'n' }] });
      await col.aggregate({ where, groupBy: ['s'], values: [{ fn: 'count', as: 'n' }] });
    };
    // Without a deadline, and for a query without an expression, the store's limit.
    await run([regex]);
    await asl.$test({}, async () => {
      callDeadline.set(2000);
      await run([plain]);
      await run([regex]);
      callDeadline.set(0);
      await run([regex]);
    });
    await store.close();
    const left = sent.find[2] ?? 0;
    assert.ok(left > 1000 && left <= 2000, String(left));
    testMatch.same(sent, {
      find: [60_000, 60_000, left, 1],
      countDocuments: [60_000, 60_000, sent.countDocuments[2], 1],
      aggregate: [60_000, 60_000, 60_000, 60_000, sent.aggregate[4], sent.aggregate[5], 1, 1],
    });
    for (const ms of [sent.countDocuments[2], sent.aggregate[4], sent.aggregate[5]]) {
      assert.ok(ms !== undefined && ms > 1000 && ms <= 2000, String(ms));
    }
  });

  test('[document-t228] a regular expression PCRE stopped at its match limit is DocumentRegexLimitError, a client error', () => {
    const store = DocumentMongodb.create('regex-limit').configure(OPTIONS).attach();
    const stopped = new mongodb.MongoServerError({
      code: 51156,
      codeName: 'Location51156',
      errmsg:
        'Error occurred while executing the regular expression in $regexMatch. Result code: match limit exceeded',
    });
    const error = store.mapError(stopped, 'query');
    assert.ok(error instanceof DocumentRegexLimitError);
    assert.ok(error instanceof UnprocessableContentError);
    assert.ok(!(error instanceof DocumentTimeoutError));
  });
});

// Against the server of DOCUMENT_MONGODB_URL (the catalog's `ly-mongo`), skipped without it.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';
// Enough documents that a filter over all of them keeps the server busy for a while.
const DOCUMENTS = 200_000;

describe.skipIf(url === undefined)('the server stops a query on a real server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/document-mongodb',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  const name = `limits_${String(process.pid)}_${String(Date.now())}`;
  let filler: DocumentMongodb | undefined;

  beforeAll(async () => {
    filler = DocumentMongodb.create('limits-filler')
      .configure({ url: url ?? '', database })
      .attach();
    await filler.connect();
    const docs = Array.from({ length: DOCUMENTS }, (_v, index) => ({
      _id: `k${String(index)}`,
      s: `text ${String(index)}`,
      n: index,
    }));
    await filler.collection(name).native.insertMany(docs, { ordered: false });
  }, 120_000);

  afterAll(async () => {
    if (filler?.isConnected === true) {
      await filler
        .collection(name)
        .native.drop()
        .catch(() => undefined);
    }
    await filler?.close();
    documents.$testReset();
  });

  /** The operations on the collection the server is still running. */
  const running = async (): Promise<unknown[]> => {
    const admin = filler?.native.db('admin');
    const result = await admin?.command({
      currentOp: 1,
      ns: `${database}.${name}`,
      active: true,
    });
    return (result?.['inprog'] as unknown[] | undefined) ?? [];
  };

  /** A filter that reads every document: `ends` runs on every one of them on the server. */
  const slow = [{ path: 's', op: 'ends' as const, values: ['no such end'] }];

  test('[document-t184] a query over its queryTimeoutMs is stopped by the server and is DocumentTimeoutError', async () => {
    const store = DocumentMongodb.create('limits-query')
      .configure({ url: url ?? '', database, queryTimeoutMs: 5 })
      .attach();
    await store.connect();
    try {
      const error = await testTool.rejectionOf(store.collection(name).count(slow));
      assert.ok(error instanceof DocumentTimeoutError);
      // The server's own MaxTimeMSExpired: the server stopped the query, not only the client.
      assert.match(error.stack ?? '', /Caused by: MongoServerError.*exceeded time limit/);
      testMatch.same(await running(), []);
    } finally {
      await store.close();
    }
  });

  test('[document-t229] an accepted expression against a very long text ends at the match limit of PCRE as DocumentRegexLimitError', async () => {
    const store = DocumentMongodb.create('limits-regex')
      .configure({ url: url ?? '', database })
      .attach();
    await store.connect();
    const col = store.collection(`${name}_regex`);
    try {
      await col.insert('long', { s: 'a'.repeat(200_000) });
      const error = await testTool.rejectionOf(
        col.find({
          where: [{ path: 's', op: 'matches', values: ['/^a*.?.?.?.?b/'], isRegexAllowed: true }],
        }),
      );
      assert.ok(error instanceof DocumentRegexLimitError, String(error));
      // An expression the engine settles in a few steps passes on the same text.
      testMatch.same(
        await col.count([{ path: 's', op: 'matches', values: ['/^a+$/'], isRegexAllowed: true }]),
        1,
      );
    } finally {
      await col.native.drop().catch(() => undefined);
      await store.close();
    }
  });

  test('[document-t185] after a socket timeout the query does not go on running on the server', async () => {
    // No queryTimeoutMs: the server's limit comes from the socket limit.
    const store = DocumentMongodb.create('limits-socket')
      .configure({ url: url ?? '', database, socketTimeoutMs: 20 })
      .attach();
    await store.connect();
    try {
      const error = await testTool.rejectionOf(
        store.collection(name).find({ where: slow, orderBy: [{ path: 's', direction: 'desc' }] }),
      );
      assert.ok(error instanceof DocumentTimeoutError);
      // The server stops the query at its maxTimeMS, at once after the client gave up.
      const until = Date.now() + 2000;
      let left = await running();
      while (left.length > 0 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        left = await running();
      }
      testMatch.same(left, []);
    } finally {
      await store.close();
    }
  });
});

describe('settings out of range', () => {
  test('[document-t186] a time outside 0..2147483647 ms or a fraction is refused in the options and at the config load', () => {
    for (const own of [
      { queryTimeoutMs: -1 },
      { socketTimeoutMs: 2_147_483_648 },
      { acquireTimeoutMs: 1.5 },
      { queryTimeoutMs: Number.POSITIVE_INFINITY },
    ]) {
      assert.throws(
        () =>
          DocumentMongodb.create('bad')
            .configure({ ...OPTIONS, ...own })
            .attach(),
        testMatch.error({ code: 'leyyo.document.invalid-options' }),
        JSON.stringify(own),
      );
      documents.$testReset();
    }
    assert.ok(
      DocumentMongodb.create('edge')
        .configure({ ...OPTIONS, queryTimeoutMs: 0, socketTimeoutMs: 2_147_483_647 })
        .attach(),
    );
    config.load({
      sources: [
        testTool.source({
          DOCUMENT_MONGODB_URL: OPTIONS.url,
          DOCUMENT_MONGODB_DATABASE: 'x',
          DOCUMENT_MONGODB_QUERY_TIMEOUT_MS: '2147483648',
        }),
      ],
    });
    assert.throws(() => config.get(DocumentMongodbConfig));
  });
});

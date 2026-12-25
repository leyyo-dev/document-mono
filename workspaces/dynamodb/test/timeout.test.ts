import { setTimeout as sleep } from 'node:timers/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { asl, callDeadline, config, ServiceUnavailableError } from '@leyyo/core';
import { DocumentAuthenticationError, DocumentTimeoutError, documents } from '@leyyo/document';
import {
  DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentDynamodb,
  DocumentDynamodbConfig,
} from '@leyyo/document-dynamodb';
import { dynamodb, dynamodbDocument } from '@leyyo/document-dynamodb/sdk';

/**
 * An HTTP server on 127.0.0.1 that answers every request as DynamoDB answers a missing table,
 * until `lose()`: then it reads the requests and never answers, like a server lost without a
 * reset.
 */
class LostDynamo {
  private readonly _sockets = new Set<Socket>();
  private _isLost = false;
  /** The error every request is answered with. */
  error = 'ResourceNotFoundException';
  /** The requests so far. */
  requests = 0;
  readonly server: Server = createServer((socket) => {
    this._sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', () => {
      this.requests++;
      if (this._isLost) {
        return;
      }
      const body = JSON.stringify({
        __type: `com.amazonaws.dynamodb.v20120810#${this.error}`,
        message: 'Requested resource not found',
      });
      socket.write(
        'HTTP/1.1 400 Bad Request\r\nContent-Type: application/x-amz-json-1.0\r\n' +
          `Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n${body}`,
      );
    });
  });

  get endpoint(): string {
    const address = this.server.address();
    return `http://127.0.0.1:${String(typeof address === 'object' && address !== null ? address.port : 0)}`;
  }

  lose(): void {
    this._isLost = true;
  }

  async stop(): Promise<void> {
    const closed = new Promise<void>((resolve) =>
      this.server.close(() => {
        resolve();
      }),
    );
    for (const socket of this._sockets) {
      socket.destroy();
    }
    await closed;
  }
}

const servers: LostDynamo[] = [];

async function serverOf(): Promise<LostDynamo> {
  const fake = new LostDynamo();
  await new Promise<void>((resolve) => fake.server.listen(0, '127.0.0.1', resolve));
  servers.push(fake);
  return fake;
}

/** A store on the fake server, without retries and with test credentials. */
function storeOf(name: string, endpoint: string, requestTimeoutMs: number): DocumentDynamodb {
  return DocumentDynamodb.create(name)
    .configure({ region: 'us-east-1', endpoint, requestTimeoutMs })
    .native({ credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 })
    .attach();
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
  await Promise.all(documents.list().map((d) => d.close().catch(() => undefined)));
  documents.$testReset();
  config.$testReset();
});

describe('refused credentials at open', () => {
  test('[document-t364] refused credentials are DocumentAuthenticationError, not a store that cannot be reached; a role that may not read the table of the ping has reached it', async () => {
    const fake = await serverOf();
    for (const error of [
      'UnrecognizedClientException',
      'InvalidSignatureException',
      'ExpiredTokenException',
    ]) {
      fake.error = error;
      fake.requests = 0;
      const store = storeOf(`refused-${error.toLowerCase()}`, fake.endpoint, 1000);
      const failure = await testTool.rejectionOf(store.connect());
      assert.ok(failure instanceof DocumentAuthenticationError, error);
      assert.equal(failure.params['op'], 'connect');
    }
    // A least-privilege role: it may use its own tables only.
    fake.error = 'AccessDeniedException';
    const narrow = storeOf('narrow', fake.endpoint, 1000);
    await narrow.connect();
    await narrow.ping();
    // On a call of its own it stays a refusal.
    const refused = await testTool.rejectionOf(narrow.collection('items').get('a'));
    assert.ok(refused instanceof DocumentAuthenticationError);
  });
});

describe('request timeout', () => {
  test('[document-t155] the defaults are 5 s to connect and 30 s per request, read from the config', () => {
    assert.equal(DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS, 5000);
    assert.equal(DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS, 30_000);
    config.load({ sources: [testTool.source({})] });
    testMatch.like(config.get(DocumentDynamodbConfig), {
      connectTimeoutMs: undefined,
      requestTimeoutMs: undefined,
    });
    config.$testReset();
    config.load({
      sources: [
        testTool.source({
          DOCUMENT_DYNAMODB_CONNECT_TIMEOUT_MS: '100',
          DOCUMENT_DYNAMODB_REQUEST_TIMEOUT_MS: '200',
        }),
      ],
    });
    testMatch.like(config.get(DocumentDynamodbConfig), {
      connectTimeoutMs: 100,
      requestTimeoutMs: 200,
    });
  });

  test('[document-t156] a request without an answer fails in time with DocumentTimeoutError, not unavailable', async () => {
    const server = await serverOf();
    const store = storeOf('lost', server.endpoint, 200);
    await store.connect();
    server.lose();
    const startedAt = Date.now();
    const error = await testTool.rejectionOf(() => store.collection('items').get('a'));
    assert.ok(error instanceof DocumentTimeoutError);
    assert.ok(!(error instanceof ServiceUnavailableError));
    assert.ok(Date.now() - startedAt < 2000);
    await assert.rejects(store.ping(), DocumentTimeoutError);
  });

  test('[document-t370] a call ends at callTimeoutMs, the tries of the SDK included; a write says it may have happened', async () => {
    const server = await serverOf();
    const store = DocumentDynamodb.create('bounded')
      .configure({
        region: 'us-east-1',
        endpoint: server.endpoint,
        requestTimeoutMs: 400,
        callTimeoutMs: 600,
      })
      .native({ credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 3 })
      .attach();
    await store.connect();
    server.lose();
    const items = store.collection('items');
    for (const call of [() => items.remove('a'), () => items.get('a')]) {
      const startedAt = performance.now();
      const error = await testTool.rejectionOf(call());
      const tookMs = performance.now() - startedAt;
      assert.ok(error instanceof DocumentTimeoutError, String(error));
      assert.equal(error.params['timeoutMs'], 600);
      assert.ok(tookMs >= 590 && tookMs < 1000, String(tookMs));
    }
    const write = await testTool.rejectionOf(items.remove('a'));
    const read = await testTool.rejectionOf(items.get('a'));
    assert.equal((write as DocumentTimeoutError).params['isAmbiguous'], true);
    assert.equal((read as DocumentTimeoutError).params['isAmbiguous'], undefined);
  });

  test('[document-t157] opening on a server that never answers fails in time', async () => {
    const server = await serverOf();
    server.lose();
    const store = storeOf('silent', server.endpoint, 200);
    const startedAt = Date.now();
    await assert.rejects(store.connect(), ServiceUnavailableError);
    assert.ok(Date.now() - startedAt < 2000);
  });

  test('[document-t373] a scan stops asking for pages at queryTimeoutMs and at the deadline of its call, so none goes on for a caller that is gone', async () => {
    let pages = 0;
    const store = DocumentDynamodb.create('endless')
      .configure({ region: 'us-east-1', endpoint: 'http://127.0.0.1:1', queryTimeoutMs: 100 })
      .native({ credentials: { accessKeyId: 'test', secretAccessKey: 'test' }, maxAttempts: 1 })
      .attach();
    vi.spyOn(dynamodb.DynamoDBClient.prototype, 'send').mockResolvedValue({} as never);
    vi.spyOn(dynamodbDocument.DynamoDBDocumentClient.prototype, 'send').mockImplementation((() => {
      pages++;
      return sleep(10, { Items: [], Count: 0, LastEvaluatedKey: { pk: 'x' } });
    }) as never);
    try {
      await store.connect();
      const items = store.collection('items');
      const where = [{ path: 'a', op: 'eq', values: [1] }] as const;
      for (const read of [() => items.find({ where }), () => items.count(where)]) {
        const error = await testTool.rejectionOf(read());
        assert.ok(error instanceof DocumentTimeoutError, String(error));
        assert.equal(error.params['timeoutMs'], 100);
      }
      pages = 0;
      await asl.$test({}, async () => {
        callDeadline.set(40);
        await assert.rejects(items.find({ where }), DocumentTimeoutError);
      });
      const seen = pages;
      assert.ok(seen > 0 && seen < 8, String(seen));
      await sleep(50);
      assert.equal(pages, seen);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

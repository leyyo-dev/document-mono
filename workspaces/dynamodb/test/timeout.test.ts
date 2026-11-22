import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { config, ServiceUnavailableError } from '@leyyo/core';
import { DocumentTimeoutError, documents } from '@leyyo/document';
import {
  DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentDynamodb,
  DocumentDynamodbConfig,
} from '@leyyo/document-dynamodb';

/**
 * An HTTP server on 127.0.0.1 that answers every request as DynamoDB answers a missing table,
 * until `lose()`: then it reads the requests and never answers, like a server lost without a
 * reset.
 */
class LostDynamo {
  private readonly _sockets = new Set<Socket>();
  private _isLost = false;
  readonly server: Server = createServer((socket) => {
    this._sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', () => {
      if (this._isLost) {
        return;
      }
      const body = JSON.stringify({
        __type: 'com.amazonaws.dynamodb.v20120810#ResourceNotFoundException',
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

describe('request timeout', () => {
  test('[document-t155] the defaults are 5 s to connect and 30 s per request, read from the config', () => {
    assert.equal(DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS, 5000);
    assert.equal(DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS, 30_000);
    config.load({ sources: [testTool.source({})] });
    testMatch.like(config.get(DocumentDynamodbConfig), {
      connectTimeoutMs: 5000,
      requestTimeoutMs: 30_000,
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

  test('[document-t157] opening on a server that never answers fails in time', async () => {
    const server = await serverOf();
    server.lose();
    const store = storeOf('silent', server.endpoint, 200);
    const startedAt = Date.now();
    await assert.rejects(store.connect(), ServiceUnavailableError);
    assert.ok(Date.now() - startedAt < 2000);
  });
});

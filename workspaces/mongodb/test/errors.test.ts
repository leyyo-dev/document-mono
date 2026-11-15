import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as dnsPromises } from 'node:dns';
import { ServiceUnavailableError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { DocumentTimeoutError, DocumentUnavailableError, documents } from '@leyyo/document';
import { DocumentMongodb, mongodb } from '@leyyo/document-mongodb';

afterEach(() => {
  vi.restoreAllMocks();
  documents.$testReset();
});

describe('[6.1] error mapping', () => {
  const store = (url = 'mongodb://127.0.0.1:1'): DocumentMongodb =>
    DocumentMongodb.create('mapping')
      .configure({ url, database: 'x' })
      .native({ serverSelectionTimeoutMS: 200 })
      .attach();

  it('[6.1.1] an operation that ran out of time is DocumentTimeoutError and leaves the store up', () => {
    const error = store().mapError(new mongodb.MongoOperationTimeoutError('timed out'), 'get');
    expect(error).toBeInstanceOf(DocumentTimeoutError);
    expect(error).not.toBeInstanceOf(ServiceUnavailableError);
  });

  it('[6.1.2] a broken connection and a closed server stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [
      new mongodb.MongoNetworkError('connection reset'),
      new mongodb.MongoServerClosedError(),
    ]) {
      expect(db.mapError(e, 'get'), e.name).toBeInstanceOf(DocumentUnavailableError);
    }
  });

  it('[6.1.3] a DNS failure of a mongodb+srv URL is DocumentUnavailableError, not a settings error', async () => {
    for (const code of ['ENOTFOUND', 'ETIMEOUT', 'ECONNREFUSED', 'ESERVFAIL', 'EAI_AGAIN']) {
      vi.spyOn(dnsPromises, 'resolve').mockRejectedValue(
        Object.assign(new Error(`querySrv ${code} _mongodb._tcp.cluster.example.com`), {
          code,
          syscall: 'querySrv',
        }),
      );
      const db = store('mongodb+srv://cluster.example.com');
      const error = await testTool.rejectionOf(db.connect());
      expect(error, code).toBeInstanceOf(DocumentUnavailableError);
      expect(db.isConnected).toBe(false);
      vi.restoreAllMocks();
      documents.$testReset();
    }
  });
});

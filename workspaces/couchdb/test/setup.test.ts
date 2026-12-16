import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import * as driver from '@leyyo/document-couchdb';
import {
  DOCUMENT_COUCHDB_CONFIG,
  DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentCouchdb,
  DocumentCouchdbConfig,
} from '@leyyo/document-couchdb';
import { nano } from '@leyyo/document-couchdb/sdk';

/** Options that are never used to connect. */
const OPTIONS = { url: 'http://127.0.0.1:1', database: 'x' };

/** Whether `field` of the config is sealed. */
const isSealed = (field: string): boolean =>
  registry
    .decoratorsOf(DocumentCouchdbConfig, { member: field })
    .some((e) => e.def.isA(registry.get(Sealed)));

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('setup without a server', () => {
  test('[document-t253] the client does not exist before connecting; a server that does not answer is DocumentUnavailableError', async () => {
    const store = DocumentCouchdb.create('early').configure(OPTIONS).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    const error = await testTool.rejectionOf(store.collection('items').get('k'));
    assert.ok(error instanceof DocumentUnavailableError);
    testMatch.like(error.params, { connection: 'early', driver: 'couchdb', op: 'get' });
  });

  test('[document-t254] connecting with its config but without a url or database is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentCouchdb.create().configure(DOCUMENT_COUCHDB_CONFIG).attach();
    await assert.rejects(store.connect(), ConfigLoadError);
  });

  test('[document-t255] re-exports nano from /sdk only; no transactions, no unique indexes', () => {
    assert.equal(typeof nano, 'function');
    assert.equal('nano' in driver, false);
    const store = DocumentCouchdb.create('caps').configure(OPTIONS).attach();
    testMatch.same(store.capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: false,
      hasDateType: false,
    });
  });

  test('[document-t256] the connection fields are sealed (dsr.9.1); the scan limit and the time limit are not', () => {
    for (const field of ['url', 'username', 'password', 'database', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
    assert.equal(isSealed('requestTimeoutMs'), false);
  });

  test('[document-t257] a request waits at most 60 s by default (dsr.10.3); 0 waits without a limit', () => {
    assert.equal(DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS, 60_000);
    const keys = { DOCUMENT_COUCHDB_URL: 'http://localhost:5984', DOCUMENT_COUCHDB_DATABASE: 'x' };
    config.load({ sources: [testTool.source(keys)] });
    assert.equal(config.get(DocumentCouchdbConfig).requestTimeoutMs, 60_000);
    config.$testReset();
    config.load({
      sources: [testTool.source({ ...keys, DOCUMENT_COUCHDB_REQUEST_TIMEOUT_MS: '0' })],
    });
    assert.equal(config.get(DocumentCouchdbConfig).requestTimeoutMs, 0);
  });

  test('[document-t258] a database name CouchDB refuses is a developer error at connect', async () => {
    for (const [index, database] of ['Orders', '_users', '1st', 'a b'].entries()) {
      const store = DocumentCouchdb.create(`bad-${String(index)}`)
        .configure({ ...OPTIONS, database })
        .attach();
      const error = await testTool.rejectionOf(store.connect());
      assert.equal((error as DeveloperError).code, 'leyyo.document.couchdb.invalid-database');
    }
  });

  test('[document-t259] credentials in the url are a developer error at attach', () => {
    assert.equal(
      testTool.codeOf(() =>
        DocumentCouchdb.create()
          .configure({ ...OPTIONS, url: 'http://admin:secret@127.0.0.1:5984' })
          .attach(),
      ),
      'leyyo.document.couchdb.credentials-in-url',
    );
  });
});

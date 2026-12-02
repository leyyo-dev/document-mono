import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, ConfigLoadError, DeveloperError, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import * as driver from '@leyyo/document-couchbase';
import {
  DOCUMENT_COUCHBASE_CONFIG,
  DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS,
  DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS,
  DocumentCouchbase,
  DocumentCouchbaseConfig,
} from '@leyyo/document-couchbase';
import { couchbase } from '@leyyo/document-couchbase/sdk';

/** Options that are never used to connect. */
const OPTIONS = { url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' };

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('setup without a server', () => {
  test('[document-t132] the cluster does not exist before connecting', async () => {
    const store = DocumentCouchbase.create('early').configure(OPTIONS).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[document-t133] connecting with its config but without a URL or bucket is a config error', async () => {
    config.load({ sources: [testTool.source()] });
    const store = DocumentCouchbase.create().configure(DOCUMENT_COUCHBASE_CONFIG).attach();
    await assert.rejects(store.connect(), ConfigLoadError);
  });

  test('[document-t134] re-exports the SDK from /sdk only and reports its capabilities', () => {
    assert.equal(typeof couchbase.connect, 'function');
    assert.equal('couchbase' in driver, false);
    testMatch.same(DocumentCouchbase.create('caps').configure(OPTIONS).attach().capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[document-t135] a connection string the SDK cannot read is a DeveloperError, never retried as unavailable', async () => {
    const store = DocumentCouchbase.create('wrong')
      .configure({ url: 'couchbase://', bucket: 'b', username: 'u', password: 'p' })
      .attach();
    const error = await testTool.rejectionOf(store.connect());
    assert.ok(error instanceof DeveloperError);
    assert.ok(!(error instanceof DocumentUnavailableError));
    assert.equal(error.code, 'leyyo.document.couchbase.bad-settings');
    assert.equal(store.isConnected, false);
  });

  test('[document-t136] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentCouchbaseConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['url', 'username', 'password', 'bucket', 'scope', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });

  test('[document-t137] key-value calls wait at most 10 s and queries 5 min by default (dsr.10.3), tuning fields', () => {
    assert.equal(DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS, 10_000);
    assert.equal(DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS, 300_000);
    const keys = {
      DOCUMENT_COUCHBASE_URL: 'couchbase://x',
      DOCUMENT_COUCHBASE_USERNAME: 'x',
      DOCUMENT_COUCHBASE_BUCKET: 'x',
    };
    config.load({ sources: [testTool.source(keys)] });
    testMatch.like(config.get(DocumentCouchbaseConfig), {
      kvTimeoutMs: 10_000,
      queryTimeoutMs: 300_000,
    });
    config.$testReset();
    config.load({
      sources: [
        testTool.source({
          ...keys,
          DOCUMENT_COUCHBASE_KV_TIMEOUT_MS: '500',
          DOCUMENT_COUCHBASE_QUERY_TIMEOUT_MS: '0',
        }),
      ],
    });
    testMatch.like(config.get(DocumentCouchbaseConfig), { kvTimeoutMs: 500, queryTimeoutMs: 0 });
    for (const field of ['kvTimeoutMs', 'queryTimeoutMs']) {
      assert.equal(
        registry
          .decoratorsOf(DocumentCouchbaseConfig, { member: field })
          .some((e) => e.def.isA(registry.get(Sealed))),
        false,
        field,
      );
    }
  });
});

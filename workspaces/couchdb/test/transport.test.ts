import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DOCUMENT_COUCHDB_CONFIG, DocumentCouchdb } from '@leyyo/document-couchdb';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
  transportPolicy.$testReset();
});

/** Loads a config of `environment` with `env`. */
function load(environment: string, env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: environment, ...env })] });
}

/** Options off loopback without TLS. */
const PLAIN = {
  url: 'http://couchdb.internal:5984',
  username: 'u',
  password: 'p',
  database: 'app',
};

describe('transport policy (common-1660)', () => {
  test('[document-t260] off loopback an http:// url is refused at attach in production; https:// goes', () => {
    load('production');
    assert.equal(
      testTool.codeOf(() => DocumentCouchdb.create().configure(PLAIN).attach()),
      'leyyo.core.transport.refused',
    );
    documents.$testReset();
    DocumentCouchdb.create()
      .configure({ ...PLAIN, url: 'https://couchdb.internal:6984' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[document-t261] an exception with a reason is accepted in production, from the options or DOCUMENT_COUCHDB_INSECURE_REASON', () => {
    load('production', {
      DOCUMENT_COUCHDB_URL: 'http://couchdb.internal:5984',
      DOCUMENT_COUCHDB_DATABASE: 'app',
      DOCUMENT_COUCHDB_INSECURE_REASON: 'mTLS by the mesh',
    });
    const main = DocumentCouchdb.create().configure(DOCUMENT_COUCHDB_CONFIG).attach();
    main.$leyyo.options();
    DocumentCouchdb.create('orders')
      .configure({ ...PLAIN, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'couchdb', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'couchdb', name: 'orders', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        DocumentCouchdb.create('blank')
          .configure({ ...PLAIN, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[document-t262] on loopback a plain connection goes without an exception, also from the config', () => {
    load('production', {
      DOCUMENT_COUCHDB_URL: 'http://localhost:5984',
      DOCUMENT_COUCHDB_DATABASE: 'app',
    });
    DocumentCouchdb.create().configure(DOCUMENT_COUCHDB_CONFIG).attach().$leyyo.options();
    DocumentCouchdb.create('local')
      .configure({ ...PLAIN, url: 'http://127.0.0.1:5984' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });
});

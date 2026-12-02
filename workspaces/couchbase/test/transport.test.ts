import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DOCUMENT_COUCHBASE_CONFIG, DocumentCouchbase } from '@leyyo/document-couchbase';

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
  url: 'couchbase://db.internal',
  username: 'app',
  password: 'secret',
  bucket: 'app',
};

describe('transport policy (common-1660)', () => {
  test('[document-t234] off loopback couchbase://, or couchbases:// with tls_verify=none, is refused at attach in production; couchbases:// goes', () => {
    load('production');
    for (const [options, native] of [
      [PLAIN, {}],
      [{ ...PLAIN, url: 'couchbases://db.internal?tls_verify=none' }, {}],
    ] as const) {
      assert.equal(
        testTool.codeOf(() =>
          DocumentCouchbase.create().configure(options).native(native).attach(),
        ),
        'leyyo.core.transport.refused',
      );
      documents.$testReset();
    }
    DocumentCouchbase.create()
      .configure({ ...PLAIN, url: 'couchbases://db.internal' })
      .native({ security: { trustStorePath: '/etc/ssl/certs/db-ca.pem' } })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[document-t235] an exception with a reason is accepted in production, from the options or DOCUMENT_COUCHBASE_INSECURE_REASON', () => {
    load('production', {
      DOCUMENT_COUCHBASE_URL: 'couchbase://db.internal',
      DOCUMENT_COUCHBASE_USERNAME: 'app',
      DOCUMENT_COUCHBASE_BUCKET: 'app',
      DOCUMENT_COUCHBASE_INSECURE_REASON: 'mTLS by the mesh',
    });
    const main = DocumentCouchbase.create().configure(DOCUMENT_COUCHBASE_CONFIG).attach();
    main.$leyyo.options();
    DocumentCouchbase.create('orders')
      .configure({ ...PLAIN, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'couchbase', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'couchbase', name: 'orders', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        DocumentCouchbase.create('blank')
          .configure({ ...PLAIN, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[document-t236] on loopback a plain connection goes without an exception, also from the config', () => {
    load('production', {
      DOCUMENT_COUCHBASE_URL: 'couchbase://127.0.0.1',
      DOCUMENT_COUCHBASE_USERNAME: 'app',
      DOCUMENT_COUCHBASE_PASSWORD: 'secret',
      DOCUMENT_COUCHBASE_BUCKET: 'app',
    });
    DocumentCouchbase.create().configure(DOCUMENT_COUCHBASE_CONFIG).attach().$leyyo.options();
    DocumentCouchbase.create('local')
      .configure({ ...PLAIN, url: 'couchbase://localhost' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });
});

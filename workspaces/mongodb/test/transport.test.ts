import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DOCUMENT_MONGODB_CONFIG, DocumentMongodb } from '@leyyo/document-mongodb';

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
const PLAIN = { url: 'mongodb://app:secret@db.internal:27017', database: 'app' };

describe('transport policy (common-1660)', () => {
  test('[document-t231] off loopback a plain URL, or TLS without verification, is refused at attach in production; TLS goes', () => {
    load('production');
    for (const [options, native] of [
      [PLAIN, {}],
      [{ ...PLAIN, url: 'mongodb://127.0.0.1:27017,db.internal:27017/?replicaSet=rs' }, {}],
      [{ ...PLAIN, url: 'mongodb+srv://app:secret@cluster.example.net/?tlsInsecure=true' }, {}],
      [{ ...PLAIN, url: 'mongodb://db.internal/?tls=true' }, { tlsAllowInvalidCertificates: true }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => DocumentMongodb.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      documents.$testReset();
    }
    for (const [options, native] of [
      [{ ...PLAIN, url: 'mongodb+srv://app:secret@cluster.example.net' }, {}],
      [{ ...PLAIN, url: 'mongodb://app:secret@db.internal/?TLS=true' }, {}],
      [PLAIN, { tls: true, tlsCAFile: '/etc/ssl/certs/db-ca.pem' }],
    ] as const) {
      DocumentMongodb.create().configure(options).native(native).attach();
      documents.$testReset();
    }
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[document-t232] an exception with a reason is accepted in production, from the options or DOCUMENT_MONGODB_INSECURE_REASON', () => {
    load('production', {
      DOCUMENT_MONGODB_URL: 'mongodb://db.internal:27017',
      DOCUMENT_MONGODB_DATABASE: 'app',
      DOCUMENT_MONGODB_INSECURE_REASON: 'mTLS by the mesh',
    });
    const main = DocumentMongodb.create().configure(DOCUMENT_MONGODB_CONFIG).attach();
    main.$leyyo.options();
    DocumentMongodb.create('orders')
      .configure({ ...PLAIN, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'mongodb', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'mongodb', name: 'orders', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        DocumentMongodb.create('blank')
          .configure({ ...PLAIN, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[document-t233] on loopback a plain connection goes without an exception, also from the config', () => {
    load('production', {
      DOCUMENT_MONGODB_URL: 'mongodb://app:secret@127.0.0.1:27017',
      DOCUMENT_MONGODB_DATABASE: 'app',
    });
    DocumentMongodb.create().configure(DOCUMENT_MONGODB_CONFIG).attach().$leyyo.options();
    DocumentMongodb.create('local')
      .configure({ ...PLAIN, url: 'mongodb://localhost:27017,[::1]:27018' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });
});

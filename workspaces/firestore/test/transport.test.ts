import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DOCUMENT_FIRESTORE_CONFIG, DocumentFirestore } from '@leyyo/document-firestore';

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
const PLAIN = { projectId: 'app', emulatorHost: 'firestore.internal:8080' };

describe('transport policy (common-1660)', () => {
  test('[document-t240] off loopback the emulator (plain text) is refused at attach in production; the endpoint of Google goes', () => {
    load('production');
    for (const [options, native] of [
      [PLAIN, {}],
      [{ projectId: 'app' }, { host: 'firestore.internal:8080', ssl: false }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() =>
          DocumentFirestore.create().configure(options).native(native).attach(),
        ),
        'leyyo.core.transport.refused',
      );
      documents.$testReset();
    }
    DocumentFirestore.create().configure({ projectId: 'app' }).attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[document-t241] an exception with a reason is accepted in production, from the options or DOCUMENT_FIRESTORE_INSECURE_REASON', () => {
    load('production', {
      DOCUMENT_FIRESTORE_PROJECT_ID: 'app',
      DOCUMENT_FIRESTORE_EMULATOR_HOST: 'firestore.internal:8080',
      DOCUMENT_FIRESTORE_INSECURE_REASON: 'mTLS by the mesh',
    });
    const main = DocumentFirestore.create().configure(DOCUMENT_FIRESTORE_CONFIG).attach();
    main.$leyyo.options();
    DocumentFirestore.create('orders')
      .configure({ ...PLAIN, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'firestore', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'firestore', name: 'orders', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        DocumentFirestore.create('blank')
          .configure({ ...PLAIN, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[document-t242] on loopback a plain connection goes without an exception, also from the config', () => {
    load('production', {
      DOCUMENT_FIRESTORE_PROJECT_ID: 'app',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
    });
    DocumentFirestore.create().configure(DOCUMENT_FIRESTORE_CONFIG).attach().$leyyo.options();
    DocumentFirestore.create('local')
      .configure({ ...PLAIN, emulatorHost: 'localhost:8080' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });
});

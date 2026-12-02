import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DOCUMENT_COSMOS_CONFIG, DocumentCosmos } from '@leyyo/document-cosmos';
import { Agent } from 'node:https';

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
const PLAIN = { endpoint: 'http://cosmos.internal:8081', key: 'a2V5', database: 'app' };

describe('transport policy (common-1660)', () => {
  test('[document-t237] off loopback an http:// endpoint, or an agent without verification, is refused at attach in production; https:// goes', () => {
    load('production');
    for (const [options, native] of [
      [PLAIN, {}],
      [
        { ...PLAIN, endpoint: 'https://cosmos.internal:8081' },
        { client: { agent: new Agent({ rejectUnauthorized: false }) } },
      ],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => DocumentCosmos.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      documents.$testReset();
    }
    DocumentCosmos.create()
      .configure({ ...PLAIN, endpoint: 'https://app.documents.azure.com:443/' })
      .native({ client: { agent: new Agent({ ca: 'a private CA' }) } })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[document-t238] an exception with a reason is accepted in production, from the options or DOCUMENT_COSMOS_INSECURE_REASON', () => {
    load('production', {
      DOCUMENT_COSMOS_ENDPOINT: 'http://cosmos.internal:8081',
      DOCUMENT_COSMOS_KEY: 'a2V5',
      DOCUMENT_COSMOS_DATABASE: 'app',
      DOCUMENT_COSMOS_INSECURE_REASON: 'mTLS by the mesh',
    });
    const main = DocumentCosmos.create().configure(DOCUMENT_COSMOS_CONFIG).attach();
    main.$leyyo.options();
    DocumentCosmos.create('orders')
      .configure({ ...PLAIN, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'cosmos', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'cosmos', name: 'orders', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        DocumentCosmos.create('blank')
          .configure({ ...PLAIN, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[document-t239] on loopback a plain connection goes without an exception, also from the config', () => {
    load('production', {
      DOCUMENT_COSMOS_ENDPOINT: 'http://localhost:8081',
      DOCUMENT_COSMOS_KEY: 'a2V5',
      DOCUMENT_COSMOS_DATABASE: 'app',
    });
    DocumentCosmos.create().configure(DOCUMENT_COSMOS_CONFIG).attach().$leyyo.options();
    DocumentCosmos.create('local')
      .configure({ ...PLAIN, endpoint: 'http://127.0.0.1:8081' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });
});

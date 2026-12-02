import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DOCUMENT_DYNAMODB_CONFIG, DocumentDynamodb } from '@leyyo/document-dynamodb';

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
const PLAIN = { region: 'eu-west-1', endpoint: 'http://dynamo.internal:8000' };

describe('transport policy (common-1660)', () => {
  test('[document-t243] off loopback an http:// endpoint is refused at attach in production; https:// and AWS go', () => {
    load('production');
    for (const [options, native] of [
      [PLAIN, {}],
      [{ region: 'eu-west-1' }, { endpoint: 'http://dynamo.internal:8000' }],
    ] as const) {
      assert.equal(
        testTool.codeOf(() => DocumentDynamodb.create().configure(options).native(native).attach()),
        'leyyo.core.transport.refused',
      );
      documents.$testReset();
    }
    DocumentDynamodb.create().configure({ region: 'eu-west-1' }).attach();
    documents.$testReset();
    DocumentDynamodb.create()
      .configure({ region: 'eu-west-1', endpoint: 'https://dynamo.internal' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });

  test('[document-t244] an exception with a reason is accepted in production, from the options or DOCUMENT_DYNAMODB_INSECURE_REASON', () => {
    load('production', {
      DOCUMENT_DYNAMODB_REGION: 'eu-west-1',
      DOCUMENT_DYNAMODB_ENDPOINT: 'http://dynamo.internal:8000',
      DOCUMENT_DYNAMODB_INSECURE_REASON: 'mTLS by the mesh',
    });
    const main = DocumentDynamodb.create().configure(DOCUMENT_DYNAMODB_CONFIG).attach();
    main.$leyyo.options();
    DocumentDynamodb.create('orders')
      .configure({ ...PLAIN, insecure: { reason: 'legacy server on a closed network' } })
      .attach();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'dynamodb', name: 'main', tls: 'none', reason: 'mTLS by the mesh' },
      { kind: 'dynamodb', name: 'orders', reason: 'legacy server on a closed network' },
    ]);
    assert.equal(transportPolicy.exceptions().length, 2);
    assert.equal(
      testTool.codeOf(() =>
        DocumentDynamodb.create('blank')
          .configure({ ...PLAIN, insecure: { reason: '' } })
          .attach(),
      ),
      'leyyo.core.transport.no-reason',
    );
  });

  test('[document-t245] on loopback a plain connection goes without an exception, also from the config', () => {
    load('production', {
      DOCUMENT_DYNAMODB_REGION: 'eu-west-1',
      AWS_ENDPOINT_URL_DYNAMODB: 'http://127.0.0.1:8000',
    });
    DocumentDynamodb.create().configure(DOCUMENT_DYNAMODB_CONFIG).attach().$leyyo.options();
    DocumentDynamodb.create('local')
      .configure({ ...PLAIN, endpoint: 'http://localhost:8000' })
      .attach();
    testMatch.same(transportPolicy.exceptions(), []);
  });
});

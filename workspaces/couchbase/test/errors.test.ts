import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentQuotaError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { couchbase } from '@leyyo/document-couchbase/sdk';

// The driver maps the SDK's errors once it loaded the SDK, on the first open of a store. A store
// that cannot open at a closed port loads it, in the sources and in the built package alike.
beforeAll(async () => {
  const closed = DocumentCouchbase.create('closed-port')
    .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
    .native({ timeouts: { bootstrapTimeout: 500 } })
    .attach();
  await assert.rejects(closed.connect(), DocumentUnavailableError);
  documents.$testReset();
}, 30_000);

afterEach(() => {
  documents.$testReset();
});

describe('error mapping', () => {
  const store = (): DocumentCouchbase =>
    DocumentCouchbase.create('mapping')
      .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
      .attach();

  test('[document-t128] timeouts are DocumentTimeoutError and leave the store up', () => {
    const db = store();
    for (const e of [
      new couchbase.TimeoutError(),
      new couchbase.UnambiguousTimeoutError(),
      new couchbase.AmbiguousTimeoutError(),
    ]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentTimeoutError, e.name);
      assert.ok(!(error instanceof ServiceUnavailableError), e.name);
    }
  });

  test('[document-t129] only an ambiguous timeout says that the write may have happened', () => {
    const db = store();
    const ambiguous = db.mapError(new couchbase.AmbiguousTimeoutError(), 'insert');
    const unambiguous = db.mapError(new couchbase.UnambiguousTimeoutError(), 'insert');
    assert.equal((ambiguous as DocumentTimeoutError).params['isAmbiguous'], true);
    assert.equal((unambiguous as DocumentTimeoutError).params['isAmbiguous'], undefined);
  });

  test('[document-t130] rate limits, quotas and a busy server are DocumentQuotaError', () => {
    const db = store();
    for (const e of [
      new couchbase.RateLimitedError(),
      new couchbase.QuotaLimitedError(),
      new couchbase.TemporaryFailureError(),
    ]) {
      const error = db.mapError(e, 'get');
      assert.ok(error instanceof DocumentQuotaError, e.name);
      assert.ok(!(error instanceof ServiceUnavailableError), e.name);
    }
  });

  test('[document-t131] a service that is not there and a cancelled request stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [
      new couchbase.ServiceNotAvailableError(),
      new couchbase.RequestCanceledError(),
    ]) {
      assert.ok(db.mapError(e, 'get') instanceof DocumentUnavailableError, e.name);
    }
  });
});

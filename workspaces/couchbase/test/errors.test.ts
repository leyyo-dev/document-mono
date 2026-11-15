import { afterEach, describe, expect, it } from 'vitest';
import { ServiceUnavailableError } from '@leyyo/core';
import {
  DocumentQuotaError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documents,
} from '@leyyo/document';
import { couchbase, DocumentCouchbase } from '@leyyo/document-couchbase';

afterEach(() => {
  documents.$testReset();
});

describe('[5.1] error mapping', () => {
  const store = (): DocumentCouchbase =>
    DocumentCouchbase.create('mapping')
      .configure({ url: 'couchbase://127.0.0.1:1', username: 'x', bucket: 'x' })
      .attach();

  it('[5.1.1] timeouts are DocumentTimeoutError and leave the store up', () => {
    const db = store();
    for (const e of [
      new couchbase.TimeoutError(),
      new couchbase.UnambiguousTimeoutError(),
      new couchbase.AmbiguousTimeoutError(),
    ]) {
      const error = db.mapError(e, 'get');
      expect(error, e.name).toBeInstanceOf(DocumentTimeoutError);
      expect(error, e.name).not.toBeInstanceOf(ServiceUnavailableError);
    }
  });

  it('[5.1.2] only an ambiguous timeout says that the write may have happened', () => {
    const db = store();
    const ambiguous = db.mapError(new couchbase.AmbiguousTimeoutError(), 'insert');
    const unambiguous = db.mapError(new couchbase.UnambiguousTimeoutError(), 'insert');
    expect((ambiguous as DocumentTimeoutError).params['isAmbiguous']).toBe(true);
    expect((unambiguous as DocumentTimeoutError).params['isAmbiguous']).toBeUndefined();
  });

  it('[5.1.3] rate limits, quotas and a busy server are DocumentQuotaError', () => {
    const db = store();
    for (const e of [
      new couchbase.RateLimitedError(),
      new couchbase.QuotaLimitedError(),
      new couchbase.TemporaryFailureError(),
    ]) {
      const error = db.mapError(e, 'get');
      expect(error, e.name).toBeInstanceOf(DocumentQuotaError);
      expect(error, e.name).not.toBeInstanceOf(ServiceUnavailableError);
    }
  });

  it('[5.1.4] a service that is not there and a cancelled request stay DocumentUnavailableError', () => {
    const db = store();
    for (const e of [
      new couchbase.ServiceNotAvailableError(),
      new couchbase.RequestCanceledError(),
    ]) {
      expect(db.mapError(e, 'get'), e.name).toBeInstanceOf(DocumentUnavailableError);
    }
  });
});

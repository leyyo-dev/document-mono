import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  ConflictError,
  connections,
  errorTexts,
  GatewayTimeoutError,
  HttpError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '@leyyo/core';
import { testMatch } from '@leyyo/core/testing';
import {
  DocumentAuthenticationError,
  DocumentChangedError,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
  DocumentPatternLengthError,
  DocumentQuotaError,
  DocumentRegexInvalidError,
  DocumentRegexLimitError,
  DocumentRegexRefusedError,
  DocumentRegexUnsafeError,
  DocumentScanLimitError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documentMetrics,
  documents,
} from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(() => {
  connections.$testReset();
  documents.$testReset();
});

describe('errors and the state of an optional store', () => {
  const PARAMS = { connection: 'main', op: 'get' };

  test('[document-t70] a busy, slow, conflicting or refused call leaves the store up; only unavailable takes it down', async () => {
    connections.markOptional('document', 'main');
    const connection = await connections.open({
      area: 'document',
      name: 'main',
      open: () => Promise.resolve(),
      unavailable: () => new DocumentUnavailableError(PARAMS),
    });
    for (const error of [
      new DocumentQuotaError(PARAMS),
      new DocumentTimeoutError(PARAMS),
      new DocumentConflictError(PARAMS),
      new DocumentAuthenticationError(PARAMS),
    ]) {
      connection.report(error);
      assert.equal(connection.isUp, true, error.name);
    }
    connection.report(new DocumentUnavailableError(PARAMS));
    assert.equal(connection.isUp, false);
    connections.stop('document');
  });

  test('[document-t71] the statuses: 429, 504, 409, and 500 for refused credentials', () => {
    assert.ok(new DocumentQuotaError(PARAMS) instanceof TooManyRequestsError);
    assert.ok(new DocumentTimeoutError(PARAMS) instanceof GatewayTimeoutError);
    assert.ok(new DocumentConflictError(PARAMS) instanceof ConflictError);
    assert.ok(!(new DocumentAuthenticationError(PARAMS) instanceof HttpError));
  });

  test('[document-t72] a conflict is counted as conflict in the metrics', () => {
    assert.equal(documentMetrics.resultOf(new DocumentConflictError(PARAMS)), 'conflict');
    assert.equal(documentMetrics.resultOf(new DocumentQuotaError(PARAMS)), 'error');
  });

  test('[document-t199] a 503 thrown by the work of a transaction comes out as it is and never marks the store down', async () => {
    const store = DocumentMemory.create('main').configure({}).attach();
    await store.connect();
    connections.markOptional('document', 'main');
    const connection = await connections.open({
      area: 'document',
      name: 'main',
      open: () => Promise.resolve(),
      unavailable: () => new DocumentUnavailableError(PARAMS),
    });
    for (const thrown of [
      new ServiceUnavailableError({ service: 'payments' }),
      new DocumentUnavailableError({ connection: 'other', op: 'get' }),
    ]) {
      const error = await store
        .transaction(async (tx) => {
          await tx.get(store.collection('items'), 'a');
          throw thrown;
        })
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      assert.equal(error, thrown);
      assert.equal(connection.isUp, true, thrown.name);
    }
    assert.equal(await store.collection('items').get('a'), undefined);
    connections.stop('document');
  });

  test('[document-t355] a taken key answers a caller with the key and no collection, while the service reads it', async () => {
    const store = DocumentMemory.create('main').configure({}).attach();
    await store.connect();
    const orders = store.collection('orders');
    await orders.insert('o1', { n: 1 });
    const taken = await orders.insert('o1', { n: 2 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(taken instanceof DocumentExistsError);
    testMatch.like(taken.params, { collection: 'orders', key: 'o1' });
    assert.equal(taken.message, 'The orders document o1 already exists');
    const json = taken.toPublicJSON();
    assert.deepEqual(json.params, { key: 'o1' });
    assert.equal(json.message, 'The document o1 already exists');
    assert.equal(errorTexts.localize(taken), json.message);
    connections.stop('document');
  });

  test('[document-t356] every error class of the package keeps the same params out of an answer', () => {
    const params = {
      connection: 'main',
      driver: 'memory',
      database: 'shop',
      container: 'docs',
      table: 'shop_orders',
      collection: 'orders',
      index: 'ux_email',
      fields: ['email'],
      op: 'insert',
    };
    for (const cls of [
      DocumentAuthenticationError,
      DocumentChangedError,
      DocumentConflictError,
      DocumentExistsError,
      DocumentMissingError,
      DocumentNotCounterError,
      DocumentPatternLengthError,
      DocumentQuotaError,
      DocumentRegexInvalidError,
      DocumentRegexLimitError,
      DocumentRegexRefusedError,
      DocumentRegexUnsafeError,
      DocumentScanLimitError,
      DocumentStoreError,
      DocumentTimeoutError,
      DocumentUnavailableError,
    ]) {
      const error = new cls(params);
      assert.deepEqual(error.toPublicJSON().params, { op: 'insert' }, cls.name);
      assert.equal(error.params['collection'], 'orders', cls.name);
    }
  });
});

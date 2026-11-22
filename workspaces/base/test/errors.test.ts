import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  ConflictError,
  connections,
  GatewayTimeoutError,
  HttpError,
  TooManyRequestsError,
} from '@leyyo/core';
import {
  DocumentAuthenticationError,
  DocumentConflictError,
  DocumentQuotaError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documentMetrics,
} from '@leyyo/document';

afterEach(() => {
  connections.$testReset();
});

describe('errors and the state of an optional store', () => {
  const PARAMS = { store: 'main', op: 'get' };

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
});

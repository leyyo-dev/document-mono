import { afterEach, describe, expect, it } from 'vitest';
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

describe('[14.1] errors and the state of an optional store', () => {
  const PARAMS = { store: 'main', op: 'get' };

  it('[14.1.1] a busy, slow, conflicting or refused call leaves the store up; only unavailable takes it down', async () => {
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
      expect(connection.isUp, error.name).toBe(true);
    }
    connection.report(new DocumentUnavailableError(PARAMS));
    expect(connection.isUp).toBe(false);
    connections.stop('document');
  });

  it('[14.1.2] the statuses: 429, 504, 409, and 500 for refused credentials', () => {
    expect(new DocumentQuotaError(PARAMS)).toBeInstanceOf(TooManyRequestsError);
    expect(new DocumentTimeoutError(PARAMS)).toBeInstanceOf(GatewayTimeoutError);
    expect(new DocumentConflictError(PARAMS)).toBeInstanceOf(ConflictError);
    expect(new DocumentAuthenticationError(PARAMS)).not.toBeInstanceOf(HttpError);
  });

  it('[14.1.3] a conflict is counted as conflict in the metrics', () => {
    expect(documentMetrics.resultOf(new DocumentConflictError(PARAMS))).toBe('conflict');
    expect(documentMetrics.resultOf(new DocumentQuotaError(PARAMS))).toBe('error');
  });
});

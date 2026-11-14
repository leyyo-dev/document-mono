import { afterEach, describe, expect, it } from 'vitest';
import { config, DeveloperError, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { DocumentDynamodb, DocumentDynamodbConfig, dynamodb } from '@leyyo/document-dynamodb';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentDynamodb.create('early').configure({}).attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] re-exports the SDK and reports its capabilities', () => {
    expect(typeof dynamodb.DynamoDBClient).toBe('function');
    expect(DocumentDynamodb.create('caps').configure({}).attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.3] an unreachable endpoint is DocumentUnavailableError', async () => {
    const store = DocumentDynamodb.create('down')
      .configure({ endpoint: 'http://127.0.0.1:1', region: 'local', tablePrefix: '' })
      .native({ maxAttempts: 1, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
      .attach();
    await expect(store.connect()).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.4] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentDynamodbConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['region', 'endpoint', 'tablePrefix']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('scanLimit')).toBe(false);
  });
});

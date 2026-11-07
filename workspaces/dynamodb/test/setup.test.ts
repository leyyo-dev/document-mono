import { afterEach, describe, expect, it } from 'vitest';
import { config, DeveloperError } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { dynamodb, DynamoStore } from '@leyyo/document-dynamodb';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = DynamoStore.create('early').attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] re-exports the SDK and reports its capabilities', () => {
    expect(typeof dynamodb.DynamoDBClient).toBe('function');
    expect(DynamoStore.create('caps').attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  it('[3.1.3] an unreachable endpoint is DocumentUnavailableError', async () => {
    const store = DynamoStore.create('down')
      .dynamo({
        endpoint: 'http://127.0.0.1:1',
        region: 'local',
        tablePrefix: '',
        maxAttempts: 1,
        credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
      })
      .attach();
    await expect(store.connect()).rejects.toThrow(DocumentUnavailableError);
  });
});

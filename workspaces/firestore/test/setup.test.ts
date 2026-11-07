import { afterEach, describe, expect, it } from 'vitest';
import { config, DeveloperError } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { DocumentFirestore, firestore } from '@leyyo/document-firestore';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentFirestore.create('early').configure({}).attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] re-exports the SDK and reports its capabilities', () => {
    expect(typeof firestore.Firestore).toBe('function');
    expect(DocumentFirestore.create('caps').configure({}).attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });
});

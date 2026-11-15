import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { config, DeveloperError, registry, Sealed } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { DocumentFirestore, DocumentFirestoreConfig, firestore } from '@leyyo/document-firestore';

afterEach(() => {
  documents.$testReset();
  config.$testReset();
});

describe('[3.1] setup without a server', () => {
  test('[3.1.1] the client does not exist before connecting', async () => {
    const store = DocumentFirestore.create('early').configure({}).attach();
    assert.equal(store.isConnected, false);
    assert.throws(() => store.native, DeveloperError);
    await assert.rejects(store.collection('items').get('k'), DocumentUnavailableError);
  });

  test('[3.1.2] re-exports the SDK and reports its capabilities', () => {
    assert.equal(typeof firestore.Firestore, 'function');
    testMatch.same(DocumentFirestore.create('caps').configure({}).attach().capabilities, {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });

  test('[3.1.3] the connection fields are sealed (dsr.9.1); the scan limit is not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(DocumentFirestoreConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['projectId', 'databaseId', 'emulatorHost']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('scanLimit'), false);
  });
});

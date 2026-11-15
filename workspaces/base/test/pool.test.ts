import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(() => {
  documents.$testReset();
});

describe('[3.2] setup and names', () => {
  test('[3.2.2] checks the collection names', () => {
    const store = DocumentMemory.create('b').configure({}).attach();
    assert.equal(
      testTool.codeOf(() => store.collection('bad-name')),
      'leyyo.document.invalid-collection',
    );
  });

  test('[3.2.3] an index needs a name and fields', async () => {
    const store = DocumentMemory.create('c').configure({}).attach();
    await store.connect();
    await assert.rejects(
      store.collection('items').ensureIndex({ name: 'ix', fields: [] }),
      DeveloperError,
    );
  });
});

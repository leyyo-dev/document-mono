import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { DocumentRegexInvalidError, queryCheck } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(async () => {
  await testResets.$testRun();
});

/** The developer error a promise rejects with. */
async function rejected(work: Promise<unknown>): Promise<DeveloperError> {
  const error = await testTool.rejectionOf(work);
  assert.ok(error instanceof DeveloperError);
  return error;
}

describe('values that may be personal data stay out of the params', () => {
  test('[document-t96] a key that is too long is kept only in sensitive', async () => {
    const store = DocumentMemory.create('people').configure({}).attach();
    await store.connect();
    const key = `${'a'.repeat(300)}@example.com`;
    const error = await rejected(store.collection('people').get(key));
    assert.equal(error.code, 'leyyo.document.invalid-key');
    assert.ok(!('key' in error.params));
    assert.equal(error.sensitive['key'], key);
    await store.close();
  });

  test('[document-t97] a regular expression that does not compile is kept only in sensitive', () => {
    let error: unknown;
    try {
      queryCheck.pattern({
        path: 'name',
        op: 'matches',
        values: ['/john(/'],
        isRegexAllowed: true,
      });
    } catch (e) {
      error = e;
    }
    // A client error since wave 4 of the audit (it came from the user), no longer a DeveloperError.
    assert.ok(error instanceof DocumentRegexInvalidError);
    assert.ok(!('pattern' in error.params));
    assert.equal(error.sensitive['pattern'], '/john(/');
  });
});

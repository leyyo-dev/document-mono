import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { queryCheck } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(async () => {
  await testResets.$testRun();
});

/** The developer error a promise rejects with. */
async function rejected(work: Promise<unknown>): Promise<DeveloperError> {
  const error = await testTool.rejectionOf(work);
  expect(error).toBeInstanceOf(DeveloperError);
  return error as DeveloperError;
}

describe('[11.1] values that may be personal data stay out of the params', () => {
  it('[11.1.1] a key that is too long is kept only in sensitive', async () => {
    const store = DocumentMemory.create('people').configure({}).attach();
    await store.connect();
    const key = `${'a'.repeat(300)}@example.com`;
    const error = await rejected(store.collection('people').get(key));
    expect(error.code).toBe('leyyo.document.invalid-key');
    expect(error.params).not.toHaveProperty('key');
    expect(error.sensitive['key']).toBe(key);
    await store.close();
  });

  it('[11.1.2] a regular expression that does not compile is kept only in sensitive', () => {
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
    expect(error).toBeInstanceOf(DeveloperError);
    expect((error as DeveloperError).params).not.toHaveProperty('pattern');
    expect((error as DeveloperError).sensitive['pattern']).toBe('/john(/');
  });
});

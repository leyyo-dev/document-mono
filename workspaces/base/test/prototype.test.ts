import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testMatch } from '@leyyo/core/testing';
import { documentMatcher, documentPatcher } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

/** What every object shares; a path never adds to it, changes it or removes from it. */
const shared = (): unknown[] =>
  Object.values(Object.getOwnPropertyDescriptors(Object.prototype)).map(
    (d: PropertyDescriptor): unknown => d.value,
  );
const SHARED = shared();

const checkShared = (): void => {
  const now = shared();
  assert.equal(now.length, SHARED.length);
  now.forEach((member, index) => {
    // The same members, with nothing put on them (`hasOwnProperty.call = true`).
    assert.equal(member, SHARED[index]);
    if (typeof member === 'function') {
      testMatch.same(Object.keys(member), []);
    }
  });
};

describe('paths named after members of Object.prototype', () => {
  test('[document-t357] a select or a patch of them stays inside the document', () => {
    const select = ['__proto__.isAdmin', 'hasOwnProperty.call', 'constructor.name', 'toString'];
    documentMatcher.selectTree(select);
    checkShared();
    testMatch.same(documentMatcher.project({ constructor: { name: 'n', x: 1 }, a: 1 }, select), {
      constructor: { name: 'n' },
    });
    testMatch.same(documentMatcher.selectPaths(['a.b', 'a', 'toString.x']), ['a', 'toString.x']);
    const patched = documentPatcher.apply(
      { a: 1 },
      {
        set: { '__proto__.isAdmin': true, 'constructor.prototype.isAdmin': true, 'b.c': 2 },
        unset: ['__proto__.toString', 'constructor.prototype.hasOwnProperty', 'a'],
      },
    );
    checkShared();
    assert.equal(Object.getPrototypeOf(patched), Object.prototype);
    testMatch.same(patched.constructor, { prototype: { isAdmin: true } });
    testMatch.same(patched['b'], { c: 2 });
    assert.equal('a' in patched, false);
  });

  test('[document-t358] a store refuses a path through __proto__ in a select, a condition and a patch', async () => {
    const store = DocumentMemory.create('proto').configure({}).attach();
    await store.connect();
    const bikes = store.collection('bikes');
    await bikes.insert('k1', { name: 'Kona' });
    const isRefused = (e: unknown): boolean =>
      e instanceof DeveloperError && e.code === 'leyyo.document.invalid-path';
    await assert.rejects(async () => bikes.find({ select: ['__proto__.isAdmin'] }), isRefused);
    await assert.rejects(
      async () => bikes.find({ where: [{ path: 'a.__proto__', op: 'null' }] }),
      isRefused,
    );
    await assert.rejects(
      async () => bikes.patch('k1', { set: { '__proto__.isAdmin': true } }),
      isRefused,
    );
    await assert.rejects(
      async () => bikes.patch('k1', { unset: ['__proto__.toString'] }),
      isRefused,
    );
    checkShared();
    await store.close();
  });
});

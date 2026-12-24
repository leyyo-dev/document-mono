import { strict as assert } from 'node:assert';
import { afterEach, describe, test, vi } from 'vitest';
import { DeveloperError, MultipleError } from '@leyyo/core';
import { documents, type DocumentCollection } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(() => {
  vi.restoreAllMocks();
  documents.$testReset();
});

/** A collection of a store that does or does not take several indexes at once. */
async function collectionOf(hasConcurrentIndexes: boolean): Promise<DocumentCollection> {
  const store = DocumentMemory.create('main').configure({}).attach();
  await store.connect();
  const capabilities = { ...store.capabilities, hasConcurrentIndexes };
  vi.spyOn(store, 'capabilities', 'get').mockReturnValue(capabilities);
  return store.collection('jobs');
}

describe('several indexes of a collection', () => {
  test('[document-t345] they are asked for at once where the store takes that, else one after the other', async () => {
    const most = async (isAtOnce: boolean): Promise<number> => {
      const collection = await collectionOf(isAtOnce);
      let running = 0;
      let seen = 0;
      vi.spyOn(collection, 'ensureIndex').mockImplementation(async () => {
        running++;
        seen = Math.max(seen, running);
        await Promise.resolve();
        running--;
      });
      await collection.ensureIndexes(
        ['a', 'b', 'c'].map((f) => ({ name: `ix_${f}`, fields: [f] })),
      );
      vi.restoreAllMocks();
      documents.$testReset();
      return seen;
    };
    assert.equal(await most(false), 1);
    assert.equal(await most(true), 3);
  });

  test('[document-t346] made at once, a failed index stops no other; a developer error comes first, several errors together', async () => {
    const collection = await collectionOf(true);
    const failures = new Map<string, Error>();
    const made: string[] = [];
    vi.spyOn(collection, 'ensureIndex').mockImplementation(async (index) => {
      await Promise.resolve();
      const failure = failures.get(index.name);
      if (failure !== undefined) {
        throw failure;
      }
      made.push(index.name);
    });
    const ensure = (): Promise<void> =>
      collection.ensureIndexes(['a', 'b', 'c'].map((name) => ({ name, fields: [name] })));
    const single = new Error('busy');
    failures.set('a', single);
    await assert.rejects(ensure(), (e) => e === single);
    assert.deepEqual(made, ['b', 'c']);
    failures.set('b', new Error('busy too'));
    await assert.rejects(ensure(), MultipleError);
    const broken = new DeveloperError('leyyo.test.broken', 'broken', {});
    failures.set('c', broken);
    await assert.rejects(ensure(), (e) => e === broken);
  });
});

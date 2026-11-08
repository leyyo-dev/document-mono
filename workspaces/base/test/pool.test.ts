import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import { DocumentHost, documents } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

/** The key of a developer error, or `undefined` for anything else. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

afterEach(() => {
  documents.$testReset();
});

describe('[3.1] pool', () => {
  it('[3.1.1] finds an attached store by its name, `main` without one', () => {
    const main = DocumentMemory.create().configure({}).attach();
    const orders = DocumentMemory.create('orders').configure({}).attach();
    expect(main.name).toBe('main');
    expect(documents.get('main')).toBe(main);
    expect(documents.get()).toBe(main);
    expect(documents.find('other')).toBeUndefined();
    expect(documents.list()).toEqual([main, orders]);
  });

  it('[3.1.2] get throws for a missing name', () => {
    expect(codeOf(() => documents.get('other'))).toBe('leyyo.document.not-found');
  });

  it('[3.1.3] refuses a second store of the same name', () => {
    DocumentMemory.create('main').configure({}).attach();
    expect(codeOf(() => DocumentMemory.create('main').configure({}).attach())).toBe(
      'leyyo.document.duplicate-name',
    );
  });
});

describe('[3.2] setup and names', () => {
  it('[3.2.1] a setup is attached once', () => {
    const setup = DocumentMemory.create('a').configure({});
    setup.attach();
    expect(codeOf(() => setup.attach())).toBe('leyyo.document.attached');
  });

  it('[3.2.2] checks the store and collection names', () => {
    expect(codeOf(() => DocumentMemory.create('Main').configure({}).attach())).toBe(
      'leyyo.document.invalid-name',
    );
    const store = DocumentMemory.create('b').configure({}).attach();
    expect(codeOf(() => store.collection('bad-name'))).toBe('leyyo.document.invalid-collection');
  });

  it('[3.2.3] an index needs a name and fields', async () => {
    const store = DocumentMemory.create('c').configure({}).attach();
    await store.connect();
    await expect(store.collection('items').ensureIndex({ name: 'ix', fields: [] })).rejects.toThrow(
      DeveloperError,
    );
  });
});

describe('[3.3] host', () => {
  it('[3.3.1] opens every store at bootstrap and closes them at shutdown', async () => {
    const one = DocumentMemory.create('one').configure({}).attach();
    const two = DocumentMemory.create('two').configure({}).attach();
    const host = new DocumentHost();
    await host.connect();
    expect([one.isConnected, two.isConnected]).toEqual([true, true]);
    await host.close();
    expect([one.isConnected, two.isConnected]).toEqual([false, false]);
  });

  it('[3.3.2] a setup left without attach() and its options stops the bootstrap', async () => {
    DocumentMemory.create('lost');
    await expect(new DocumentHost().connect()).rejects.toThrow(DeveloperError);
  });
});

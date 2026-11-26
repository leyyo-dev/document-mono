import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, DocumentScanLimitError } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import { documentSuite, documentUniqueSuite } from '@leyyo/document/testing/suite';

// The shared suite on a store that answers nothing itself: every query runs on the scan path of
// the base and every transaction is buffered, so both paths pass what the drivers pass.
const narrow = async (name: string) => {
  const store = DocumentMemory.create(name.replaceAll('_', '-'))
    .configure({ isNarrow: true })
    .attach();
  await store.connect();
  return { collection: store.collection(name) };
};

documentSuite(7, narrow);

describe('scan limit', () => {
  afterEach(() => {
    documents.$testReset();
  });

  const filled = async (name: string, limit?: number) => {
    const store = DocumentMemory.create(name)
      .configure({ isNarrow: true, ...(limit === undefined ? {} : { scanLimit: limit }) })
      .attach();
    await store.connect();
    const col = store.collection('items');
    for (const n of [1, 2, 3]) {
      await col.insert(`k${String(n)}`, { n });
    }
    return col;
  };

  test('[document-t75] a scan reads at most the limit, and fails past it', async () => {
    const col = await filled('limited', 3);
    assert.equal(col.store.scanLimit, 3);
    assert.equal(await col.count([{ path: 'n', op: 'gt', values: [1] }]), 2);
    await col.insert('k4', { n: 4 });
    const error = await testTool.rejectionOf(
      col.find({ where: [{ path: 'n', op: 'gt', values: [3] }] }),
    );
    assert.ok(error instanceof DocumentScanLimitError);
    testMatch.like(error.params, { limit: 3, op: 'find' });
  });

  test('[document-t76] 0 refuses every scan; the default is 10 000', async () => {
    const refused = await filled('refused', 0);
    await assert.rejects(
      refused.count([{ path: 'n', op: 'eq', values: [1] }]),
      DocumentScanLimitError,
    );
    // No conditions leave nothing to the base, so even a narrow store counts without a scan.
    assert.equal(await refused.count([]), 3);
    assert.equal((await filled('unlimited')).store.scanLimit, 10_000);
  });

  test('[document-t77] the limit is a non-negative integer of the options, given once', () => {
    assert.throws(
      () => DocumentMemory.create('bad').configure({ scanLimit: -1 }).attach(),
      DeveloperError,
    );
    assert.throws(
      () => DocumentMemory.create('twice').configure({ scanLimit: 1 }).configure({ scanLimit: 2 }),
      DeveloperError,
    );
  });

  test('[document-t78] a query the store answers needs no scan, whatever the limit', async () => {
    const store = DocumentMemory.create('wide').configure({ scanLimit: 0 }).attach();
    await store.connect();
    const col = store.collection('items');
    await col.insert('k1', { n: 1 });
    assert.equal(await col.count([{ path: 'n', op: 'eq', values: [1] }]), 1);
  });
});

documentUniqueSuite(7, 6, narrow);

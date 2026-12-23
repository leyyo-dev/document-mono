import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { documentMatcher, type DocumentOrder } from '@leyyo/document';

describe('the key at the end of an order', () => {
  test('[document-t332] the key runs in the direction of the last order term, ascending without one; its comparison follows', () => {
    const asc: DocumentOrder = { path: 'a', direction: 'asc' };
    const desc: DocumentOrder = { path: 'b', direction: 'desc' };
    assert.equal(documentMatcher.keyDirection([]), 'asc');
    assert.equal(documentMatcher.keyDirection([asc]), 'asc');
    assert.equal(documentMatcher.keyDirection([desc]), 'desc');
    // Of several terms the last one decides, whatever the others say.
    assert.equal(documentMatcher.keyDirection([desc, asc]), 'asc');
    assert.equal(documentMatcher.keyDirection([asc, desc]), 'desc');
    assert.equal(documentMatcher.compareKeys('k1', 'k2', [asc]), -1);
    assert.equal(documentMatcher.compareKeys('k1', 'k2', [desc]), 1);
    assert.equal(documentMatcher.compareKeys('k2', 'k1', [asc, desc]), -1);
    assert.equal(documentMatcher.compareKeys('k1', 'k1', [desc]), 0);
    assert.equal(documentMatcher.compareKeys('k1', 'k2', []), -1);
    // A whole sort: descending is the ascending one reversed, the ties too.
    const docs = [
      { key: 'k3', value: { a: 1 } },
      { key: 'k1', value: { a: 2 } },
      { key: 'k2', value: { a: 1 } },
      { key: 'k4', value: { a: 2 } },
    ];
    const sorted = (orderBy: readonly DocumentOrder[]): string[] =>
      [...docs]
        .sort(
          (x, y) =>
            documentMatcher.compare(x.value, y.value, orderBy) ||
            documentMatcher.compareKeys(x.key, y.key, orderBy),
        )
        .map((d) => d.key);
    const up = sorted([asc]);
    assert.deepEqual(up, ['k2', 'k3', 'k1', 'k4']);
    assert.deepEqual(sorted([{ path: 'a', direction: 'desc' }]), [...up].reverse());
  });
});

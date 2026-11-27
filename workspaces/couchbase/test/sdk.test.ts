import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** The SDK modules loaded so far. */
const loaded = vi.hoisted(() => new Set<string>());

// A stand-in of the SDK that tells when it is loaded.
vi.mock('couchbase', () => {
  loaded.add('couchbase');
  return { default: { connect: () => undefined } };
});

describe('the entries of the Couchbase driver', () => {
  test('[document-t211] the main entry loads no SDK; the SDK comes from /sdk', async () => {
    const driver = await import('@leyyo/document-couchbase');
    assert.equal(typeof driver.DocumentCouchbase.create, 'function');
    assert.equal('couchbase' in driver, false);
    assert.deepEqual([...loaded], []);
    const sdk = await import('@leyyo/document-couchbase/sdk');
    assert.equal(typeof sdk.couchbase.connect, 'function');
    assert.deepEqual([...loaded], ['couchbase']);
  });
});

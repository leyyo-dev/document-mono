import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** The client modules loaded so far. */
const loaded = vi.hoisted(() => new Set<string>());

// A stand-in of nano that tells when it is loaded.
vi.mock('nano', () => {
  loaded.add('nano');
  return { default: () => undefined };
});

describe('the entries of the CouchDB driver', () => {
  test('[document-t267] the main entry loads no client; nano comes from /sdk', async () => {
    const driver = await import('@leyyo/document-couchdb');
    assert.equal(typeof driver.DocumentCouchdb.create, 'function');
    assert.equal('nano' in driver, false);
    assert.deepEqual([...loaded], []);
    const sdk = await import('@leyyo/document-couchdb/sdk');
    assert.equal(typeof sdk.nano, 'function');
    assert.deepEqual([...loaded], ['nano']);
  });
});

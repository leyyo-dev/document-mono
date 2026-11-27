import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** The driver modules loaded so far. */
const loaded = vi.hoisted(() => new Set<string>());

// A stand-in of the MongoDB driver that tells when it is loaded.
vi.mock('mongodb', () => {
  loaded.add('mongodb');
  return { MongoClient: () => undefined };
});

describe('the entries of the MongoDB store', () => {
  test('[document-t212] the main entry loads no MongoDB driver; the driver comes from /sdk', async () => {
    const store = await import('@leyyo/document-mongodb');
    assert.equal(typeof store.DocumentMongodb.create, 'function');
    assert.equal('mongodb' in store, false);
    assert.deepEqual([...loaded], []);
    const sdk = await import('@leyyo/document-mongodb/sdk');
    assert.equal(typeof sdk.mongodb.MongoClient, 'function');
    assert.deepEqual([...loaded], ['mongodb']);
  });
});

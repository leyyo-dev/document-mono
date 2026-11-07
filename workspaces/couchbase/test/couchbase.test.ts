import { describe } from 'vitest';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { CouchbaseStore } from '@leyyo/document-couchbase';

// Runs against a real server when COUCHBASE_URL is set (e.g. the local docker Couchbase), with
// COUCHBASE_USERNAME, COUCHBASE_PASSWORD and COUCHBASE_BUCKET; skipped otherwise. Each run creates
// a collection of its own and drops it at the end.
const env = process.env;
const url = env['COUCHBASE_URL'];
const bucket = env['COUCHBASE_BUCKET'] ?? 'leyyo_test';

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const create: DocumentSuiteFactory = async (name) => {
  const store = CouchbaseStore.create(name.replaceAll('_', '-'))
    .couchbase({
      url: url ?? '',
      bucket,
      scope: '_default',
      username: env['COUCHBASE_USERNAME'] ?? '',
      password: env['COUCHBASE_PASSWORD'] ?? '',
    })
    .attach();
  await store.connect();
  const { bucket: opened } = store.connected;
  await opened.collections().createCollection(name, '_default');
  const collection = store.collection(name);
  // A new collection takes a moment before it accepts writes and queries.
  for (let attempt = 0; ; attempt++) {
    try {
      await collection.native.upsert('probe', {});
      await collection.native.remove('probe');
      break;
    } catch (e) {
      if (attempt > 40) {
        throw e;
      }
      await wait(250);
    }
  }
  await store.native.query(`CREATE PRIMARY INDEX ON ${collection.keyspace}`);
  return {
    collection,
    dispose: async () => {
      await opened.collections().dropCollection(name, '_default');
    },
  };
};

describe.skipIf(url === undefined)(
  '[2] couchbase',
  () => {
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

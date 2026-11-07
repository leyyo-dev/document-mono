import { describe } from 'vitest';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { DocumentCouchbase } from '@leyyo/document-couchbase';

// Runs against a real server when DOCUMENT_COUCHBASE_URL is set (e.g. the local docker Couchbase), with
// DOCUMENT_COUCHBASE_USERNAME, DOCUMENT_COUCHBASE_PASSWORD and DOCUMENT_COUCHBASE_BUCKET; skipped otherwise. Each run creates
// a collection of its own and drops it at the end.
const env = process.env;
const url = env['DOCUMENT_COUCHBASE_URL'];
const bucket = env['DOCUMENT_COUCHBASE_BUCKET'] ?? 'leyyo_test';

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentCouchbase.create(name.replaceAll('_', '-'))
    .configure({
      url: url ?? '',
      bucket,
      scope: '_default',
      username: env['DOCUMENT_COUCHBASE_USERNAME'] ?? '',
      password: env['DOCUMENT_COUCHBASE_PASSWORD'] ?? '',
    })
    .attach();
  await store.connect();
  const { bucket: opened } = store.connected;
  const collection = store.collection(name);
  await collection.ensureCollection();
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

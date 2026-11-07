import { describe } from 'vitest';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { DocumentMongodb } from '@leyyo/document-mongodb';

// Runs against a real server when DOCUMENT_MONGODB_URL is set (a replica set, for transactions), with
// DOCUMENT_MONGODB_DATABASE (`leyyo_test` by default); skipped otherwise. Each run writes to a collection
// of its own and drops it at the end.
const env = process.env;
const url = env['DOCUMENT_MONGODB_URL'];
const database = env['DOCUMENT_MONGODB_DATABASE'] ?? 'leyyo_test';

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentMongodb.create(name.replaceAll('_', '-'))
    .configure({ url: url ?? '', database })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: async () => {
      await collection.native.drop();
    },
  };
};

describe.skipIf(url === undefined)(
  '[2] mongodb',
  () => {
    documentSuite(2, create);
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

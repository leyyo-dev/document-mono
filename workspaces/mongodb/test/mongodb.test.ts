import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document-testing';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when DOCUMENT_MONGODB_URL is set (a replica set, for transactions), with
// DOCUMENT_MONGODB_DATABASE (`leyyo_test` by default); skipped otherwise. Each run writes to a collection
// of its own and drops it at the end.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';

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
  'mongodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/document-mongodb',
      target: 'MongoDB 8 (mongo:8)',
      kind: 'container',
    });
    documentSuite(2, create);
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

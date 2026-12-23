import { describe } from 'vitest';
import { testTool } from '@leyyo/core/testing';
import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document-testing';
import { DocumentDynamodb } from '@leyyo/document-dynamodb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against DynamoDB Local when DOCUMENT_DYNAMODB_ENDPOINT is set (`http://host:port`), skipped
// otherwise. Each run creates a table of its own and deletes it at the end.
const endpoint = testTool.envOf('DOCUMENT_DYNAMODB')['endpoint'];

const create: DocumentSuiteFactory = async (name) => {
  const store = DocumentDynamodb.create(name.replaceAll('_', '-'))
    .configure({
      endpoint: endpoint ?? '',
      region: 'local',
      tablePrefix: 'leyyo_test_',
      // A new index settles for indexRefreshMs before it is filled (a minute by default).
      indexRefreshMs: 20,
    })
    .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
    .attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureCollection();
  return {
    collection,
    dispose: async () => {
      await store.connected.raw.send(new DeleteTableCommand({ TableName: collection.table }));
    },
  };
};

describe.skipIf(endpoint === undefined)(
  'dynamodb',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/document-dynamodb',
      target: 'DynamoDB Local (amazon/dynamodb-local:latest)',
      kind: 'emulator',
    });
    documentSuite(2, create);
    // The store has no unique indexes: the suite checks that it refuses them.
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

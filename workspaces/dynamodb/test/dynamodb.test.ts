import { describe } from 'vitest';
import { DeleteTableCommand } from '@aws-sdk/client-dynamodb';
import { documentSuite } from '@leyyo/document/testing';
import { DynamoStore } from '@leyyo/document-dynamodb';

// Runs against DynamoDB Local when DYNAMODB_ENDPOINT is set (`http://host:port`), skipped
// otherwise. Each run creates a table of its own and deletes it at the end.
const endpoint = process.env['DYNAMODB_ENDPOINT'];

describe.skipIf(endpoint === undefined)(
  '[2] dynamodb',
  () => {
    documentSuite(2, async (name) => {
      const store = DynamoStore.create(name.replaceAll('_', '-'))
        .dynamo({
          endpoint: endpoint ?? '',
          region: 'local',
          tablePrefix: 'leyyo_test_',
          credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
        })
        .attach();
      await store.connect();
      const collection = store.collection(name);
      await collection.ensureTable();
      return {
        collection,
        dispose: async () => {
          await store.connected.raw.send(new DeleteTableCommand({ TableName: collection.table }));
        },
      };
    });
  },
  120_000,
);

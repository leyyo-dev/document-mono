import { describe } from 'vitest';
import {
  documentSuite,
  documentUniqueSuite,
  type DocumentSuiteFactory,
} from '@leyyo/document/testing';
import { PostgresStore } from '@leyyo/document-postgres';
import { PostgresDatabase } from '@leyyo/sql-postgres';

// Runs against a real server when POSTGRES_URL is set (`postgres://user:password@host:5432/db`);
// skipped otherwise. Each run creates a table of its own and drops it at the end.
const url = process.env['POSTGRES_URL'];

const create: DocumentSuiteFactory = async (name) => {
  const { hostname, port, pathname, username, password } = new URL(url ?? '');
  const prefix = name.replaceAll('_', '-');
  const database = PostgresDatabase.create(`${prefix}-db`)
    .sql({
      host: hostname,
      port: Number(port || '5432'),
      database: pathname.slice(1),
      user: decodeURIComponent(username),
      password: decodeURIComponent(password),
    })
    .attach();
  const store = PostgresStore.create(prefix).database(database).attach();
  await store.connect();
  const collection = store.collection(name);
  await collection.ensureTable();
  return {
    collection,
    dispose: async () => {
      await database.execute(`DROP TABLE IF EXISTS ${collection.table}`);
      await database.close();
    },
  };
};

describe.skipIf(url === undefined)(
  '[2] postgres',
  () => {
    documentSuite(2, create);
    documentUniqueSuite(2, 5, create);
  },
  120_000,
);

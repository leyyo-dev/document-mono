import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { documents } from '@leyyo/document';
import { PostgresStore, type PostgresCollection } from '@leyyo/document-postgres';
import { sqls } from '@leyyo/sql';
import { PostgresDatabase } from '@leyyo/sql-postgres';

// What only the PostgreSQL store does; against the server of POSTGRES_URL, skipped without it.
const url = process.env['POSTGRES_URL'];

describe.skipIf(url === undefined)('[4.1] values in SQL', () => {
  let database: PostgresDatabase | undefined;
  let col: PostgresCollection;

  beforeAll(async () => {
    const { hostname, port, pathname, username, password } = new URL(url ?? '');
    database = PostgresDatabase.create('literals-db')
      .sql({
        host: hostname,
        port: Number(port || '5432'),
        database: pathname.slice(1),
        user: decodeURIComponent(username),
        password: decodeURIComponent(password),
      })
      .attach();
    const store = PostgresStore.create('literals').database('literals-db').attach();
    await store.connect();
    col = store.collection(`literals_${String(process.pid)}_${String(Date.now())}`);
    await col.ensureTable();
    await col.insert('a', { s: "o'k; DROP TABLE x", n: 1, o: { "k'": 1 } });
    await col.insert('b', { s: '$1', n: 2 });
  });

  afterAll(async () => {
    if (database?.isConnected === true) {
      await database.execute(`DROP TABLE IF EXISTS ${col.table}`);
      await database.close();
    }
    documents.$testReset();
    sqls.$testReset();
  });

  it('[4.1.1] quotes and placeholders in values are data', async () => {
    const keys = async (s: string): Promise<string[]> =>
      (await col.find({ where: [{ path: 's', op: 'eq', values: [s] }] })).map((r) => r.key);
    expect(await keys("o'k; DROP TABLE x")).toEqual(['a']);
    expect(await keys('$1')).toEqual(['b']);
    expect(await col.count([{ path: 'o', op: 'exists', values: ["k'"] }])).toBe(1);
  });

  it('[4.1.2] a partial index writes its values as literals', async () => {
    const name = `ix_${col.name}_s`;
    await col.ensureIndex({
      name,
      fields: ['s', 'n'],
      where: [
        { path: 's', op: 'in', values: ["o'k", '$1'] },
        { path: 'o', op: 'exists', values: ["k'"] },
        { path: 'n', op: 'between', values: [-1, 2.5] },
        { path: 's', op: 'matches', values: ["o'*"] },
      ],
    });
    const found = await database?.execute<{ def: string }>(
      'SELECT indexdef AS def FROM pg_indexes WHERE indexname = $1',
      [name],
    );
    expect(found?.rows[0]?.def).toContain("'\"o''k\"'::jsonb");
  });
});

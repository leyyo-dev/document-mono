import { afterEach, describe, expect, it } from 'vitest';
import { container, DeveloperError, token } from '@leyyo/core';
import { documents, DocumentUnavailableError } from '@leyyo/document';
import { PostgresStore } from '@leyyo/document-postgres';
import { sqls } from '@leyyo/sql';
import type { PostgresDatabase } from '@leyyo/sql-postgres';

afterEach(() => {
  documents.$testReset();
  sqls.$testReset();
});

const codeOf = async (call: () => Promise<unknown>): Promise<unknown> =>
  call().then(
    () => undefined,
    (e: unknown) => (e as DeveloperError).code,
  );

describe('[3.1] setup without a server', () => {
  it('[3.1.1] the database is not there before connecting', async () => {
    const store = PostgresStore.create('early').attach();
    expect(store.isConnected).toBe(false);
    expect(() => store.native).toThrow(DeveloperError);
    expect(store.collection('items').table).toBe('"public"."items"');
    await expect(store.collection('items').get('k')).rejects.toThrow(DocumentUnavailableError);
  });

  it('[3.1.2] connecting without a database of that name is a developer error', async () => {
    const store = PostgresStore.create('none').database('missing').attach();
    expect(await codeOf(() => store.connect())).toBe('leyyo.sql.not-found');
  });

  it('[3.1.3] a token of something else is a developer error', async () => {
    const key = token<PostgresDatabase>('test.document.postgres.NotADatabase');
    container.provide(key, { useValue: {} as PostgresDatabase });
    const store = PostgresStore.create('wrong').database(key).attach();
    expect(await codeOf(() => store.connect())).toBe(
      'leyyo.document.postgres.not-a-postgres-database',
    );
  });

  it('[3.1.4] a schema is an identifier', () => {
    expect(() => PostgresStore.create('bad').schema('a-b').attach()).toThrow(DeveloperError);
    expect(PostgresStore.create('own').schema('docs').attach().collection('x').table).toBe(
      '"docs"."x"',
    );
  });

  it('[3.1.5] reports its capabilities', () => {
    expect(PostgresStore.create('caps').attach().capabilities).toEqual({
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
    });
  });
});

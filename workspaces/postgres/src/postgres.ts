import { BaseError, container, DeveloperError, Token } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  DocumentStore,
  DocumentUnavailableError,
  type DocumentCapabilities,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentIndex,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
} from '@leyyo/document';
import { SqlAuthenticationError, SqlUnavailableError, sqls } from '@leyyo/sql';
import { PostgresDatabase } from '@leyyo/sql-postgres';
import { randomUUID } from 'node:crypto';
import { PostgresSql } from './sql.ts';

/** The pg pool of a PostgreSQL database. */
type PgPool = PostgresDatabase['native'];

/** A pg client taken from the pool: the promise form of `Pool.connect`. */
type PgClient = PgPool['connect'] extends { (): Promise<infer C>; (callback: never): void }
  ? C
  : never;

/** A row of a collection's table. */
interface Row {
  readonly key: string;
  readonly value: DocumentValue;
  readonly cas: string;
}

/** Options a PostgreSQL document setup collects, by setup method. */
export interface PostgresStoreSetupOptions {
  readonly database?: string | Token<PostgresDatabase> | PostgresDatabase;
  readonly schema?: string;
}

/** The setup of `PostgresStore`: `.database(...)`, `.schema(...)`, `.attach()`. */
export class PostgresStoreSetup extends DocumentSetup<PostgresStore, PostgresStoreSetupOptions> {
  /**
   * The database of `@leyyo/sql-postgres` the tables live in, by its name, a DI token or itself
   * (`prv.6.3`); `default` when left out.
   */
  database(database: string | Token<PostgresDatabase> | PostgresDatabase): this {
    return this.set('database', database);
  }

  /** The schema of the tables; `public` when left out. */
  schema(schema: string): this {
    return this.set('schema', schema);
  }
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
// The SQLSTATE of a broken unique index or key.
const UNIQUE_VIOLATION = '23505';

/** A new CAS. */
function newCas(): string {
  return randomUUID();
}

/** A row as a record. */
function toRecord(row: Row): DocumentRecord {
  return { key: row.key, value: row.value, cas: row.cas };
}

/** Whether a value is a plain object (not an array, not null). */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The body after a patch: set paths are created, a parent that is not an object is replaced. */
function patched(value: DocumentValue, patch: DocumentPatch): DocumentValue {
  const next = structuredClone(value);
  for (const [path, v] of Object.entries(patch.set ?? {})) {
    const segments = path.split('.');
    const last = segments.pop() ?? path;
    let target: Record<string, unknown> = next;
    for (const segment of segments) {
      const child = target[segment];
      target = isObject(child) ? child : (target[segment] = {});
    }
    target[last] = structuredClone(v);
  }
  for (const path of patch.unset ?? []) {
    const segments = path.split('.');
    const last = segments.pop() ?? path;
    let parent: unknown = next;
    for (const segment of segments) {
      parent = isObject(parent) ? parent[segment] : undefined;
    }
    if (isObject(parent)) {
      Reflect.deleteProperty(parent, last);
    }
  }
  return next;
}

/**
 * A document store on PostgreSQL, over a database of `@leyyo/sql-postgres`:
 * `PostgresStore.create().database('main').attach()`, for services that have PostgreSQL and no
 * document database. A collection is a table `(key text PRIMARY KEY, value jsonb, cas text)`,
 * created by a command (`ensureTable`), like its indexes. The store opens the database when it is
 * not open and never closes it: the database belongs to its own host.
 */
export class PostgresStore extends DocumentStore<PgPool> {
  /** The schema of the tables. */
  readonly schema: string;
  private readonly _database: string | Token<PostgresDatabase> | PostgresDatabase | undefined;
  private _resolved: PostgresDatabase | undefined;

  /** The setup of a PostgreSQL document store. */
  static create(name?: string): PostgresStoreSetup {
    return new PostgresStoreSetup(name, (o, n) => new PostgresStore(n, o));
  }

  /**
   * Takes the name and the options.
   * @throws {DeveloperError} `leyyo.document.postgres.invalid-schema`.
   */
  protected constructor(name: string | undefined, options: Readonly<PostgresStoreSetupOptions>) {
    super('postgres', name);
    this._database = options.database;
    this.schema = options.schema ?? 'public';
    if (!IDENTIFIER.test(this.schema)) {
      throw new DeveloperError(
        'leyyo.document.postgres.invalid-schema',
        'A schema name is letters, digits and underscores, not starting with a digit',
        { store: this.name, schema: this.schema },
      );
    }
  }

  /**
   * The pg pool of the database.
   * @throws {DeveloperError} `leyyo.document.postgres.not-connected` before `connect`.
   */
  get native(): PgPool {
    return this.database.native;
  }

  /**
   * The database of `@leyyo/sql-postgres`.
   * @throws {DeveloperError} `leyyo.document.postgres.not-connected` before `connect`.
   */
  get database(): PostgresDatabase {
    if (this._resolved === undefined) {
      throw new DeveloperError(
        'leyyo.document.postgres.not-connected',
        'The PostgreSQL database is there once the store is connected',
        { store: this.name },
      );
    }
    return this._resolved;
  }

  /** Whether the store is connected and its database open. */
  get isConnected(): boolean {
    return this._resolved?.isConnected === true;
  }

  /**
   *
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: true, hasTransactions: true, hasDateType: false };
  }

  /**
   * Opens the database when it is not open.
   * @throws {DeveloperError} `leyyo.sql.not-found` and the other checks of `sqls.get`,
   * `leyyo.document.postgres.not-a-postgres-database` for a token of something else.
   * @throws {DocumentUnavailableError} When the database cannot be reached.
   */
  async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }
    const database = this._resolve();
    try {
      await database.connect();
    } catch (e) {
      throw DocumentUnavailableError.from(e, { store: this.name, op: 'connect' });
    }
    this._resolved = database;
  }

  /** Lets the database go; it stays open for its other users and closes with its own host. */
  close(): Promise<void> {
    this._resolved = undefined;
    return Promise.resolve();
  }

  /**
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  collection(name: string): PostgresCollection {
    return new PostgresCollection(this, name);
  }

  /**
   * Turns a pg error into the error of the document base; unknown ones stay as they are, for the
   * base to wrap.
   */
  mapError(e: unknown, params: Record<string, unknown>): unknown {
    if (e instanceof BaseError || this._resolved === undefined) {
      return e;
    }
    const { code, constraint } = (e ?? {}) as { code?: unknown; constraint?: unknown };
    if (code === UNIQUE_VIOLATION) {
      // The primary key is `{table}_pkey`; any other constraint is a unique index.
      const index =
        typeof constraint === 'string' && !constraint.endsWith('_pkey') ? constraint : undefined;
      return new DocumentExistsError(index === undefined ? params : { ...params, index });
    }
    const mapped = this._resolved.mapError(e);
    if (mapped instanceof SqlUnavailableError || mapped instanceof SqlAuthenticationError) {
      return DocumentUnavailableError.from(e, params);
    }
    return e;
  }

  /**
   * Runs the work on one client in a transaction: committed when it returns, rolled back when it
   * throws, the error coming out as it was thrown.
   */
  async inTransaction<T>(work: (client: PgClient) => Promise<T>): Promise<T> {
    const client: PgClient = await this.native.connect();
    let isBroken = false;
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // A client that cannot roll back is not given back to the pool.
        isBroken = true;
      }
      throw e;
    } finally {
      client.release(isBroken);
    }
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.native.query('SELECT 1');
    } catch (e) {
      throw this.mapError(e, { store: this.name, op: 'ping' });
    }
  }

  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    try {
      return await this.inTransaction((client) => work(new PostgresTransaction(client)));
    } catch (e) {
      throw this.mapError(e, { store: this.name, op: 'transaction' });
    }
  }

  /** The database given by its name, a DI token or itself. */
  private _resolve(): PostgresDatabase {
    const given = this._database;
    if (given === undefined || typeof given === 'string') {
      return sqls.get(PostgresDatabase, given);
    }
    const value: unknown = given instanceof Token ? container.get(given) : given;
    if (!(value instanceof PostgresDatabase)) {
      throw new DeveloperError(
        'leyyo.document.postgres.not-a-postgres-database',
        'Only a database of @leyyo/sql-postgres can carry the document store',
        { store: this.name, ...(given instanceof Token ? { token: given.toString() } : {}) },
      );
    }
    return value;
  }
}

/** The work of a PostgreSQL transaction; every statement runs on its client. */
class PostgresTransaction implements DocumentTransaction {
  private readonly _client: PgClient;
  private readonly _reads = new WeakSet<DocumentRecord>();

  constructor(client: PgClient) {
    this._client = client;
  }

  async get(collection: DocumentCollection, key: string): Promise<DocumentRecord | undefined> {
    // Locked until the transaction ends, so its replace or remove does not race.
    const result = await this._client.query<Row>(
      `SELECT key, value, cas FROM ${this._table(collection)} WHERE key = $1 FOR UPDATE`,
      [key],
    );
    const row = result.rows[0];
    if (row === undefined) {
      return undefined;
    }
    const record = toRecord(row);
    this._reads.add(record);
    return record;
  }

  async insert(collection: DocumentCollection, key: string, value: DocumentValue): Promise<void> {
    const result = await this._client.query(
      `INSERT INTO ${this._table(collection)} (key, value, cas) VALUES ($1, $2::jsonb, $3) ` +
        'ON CONFLICT (key) DO NOTHING',
      [key, JSON.stringify(value), newCas()],
    );
    if (result.rowCount === 0) {
      throw new DocumentExistsError({ key, collection: collection.name });
    }
  }

  async replace(
    collection: DocumentCollection,
    record: DocumentRecord,
    value: DocumentValue,
  ): Promise<void> {
    this._read(collection, record);
    const result = await this._client.query(
      `UPDATE ${this._table(collection)} SET value = $2::jsonb, cas = $3 WHERE key = $1 AND cas = $4`,
      [record.key, JSON.stringify(value), newCas(), record.cas],
    );
    if (result.rowCount === 0) {
      throw new DocumentChangedError({ key: record.key, collection: collection.name });
    }
  }

  async remove(collection: DocumentCollection, record: DocumentRecord): Promise<void> {
    this._read(collection, record);
    const result = await this._client.query(
      `DELETE FROM ${this._table(collection)} WHERE key = $1 AND cas = $2`,
      [record.key, record.cas],
    );
    if (result.rowCount === 0) {
      throw new DocumentChangedError({ key: record.key, collection: collection.name });
    }
  }

  private _table(collection: DocumentCollection): string {
    return (collection as PostgresCollection).table;
  }

  private _read(collection: DocumentCollection, record: DocumentRecord): void {
    if (!this._reads.has(record)) {
      throw new DeveloperError(
        'leyyo.document.postgres.not-read',
        'A transaction replaces or removes only records it read itself',
        { key: record.key, collection: collection.name },
      );
    }
  }
}

/** A collection of `PostgresStore`: a table of its schema. */
export class PostgresCollection extends DocumentCollection<PgPool> {
  private readonly _store: PostgresStore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  constructor(store: PostgresStore, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The pg pool; the table is `table`. */
  get native(): PgPool {
    return this._store.native;
  }

  /** `"schema"."collection"`. */
  get table(): string {
    return `"${this._store.schema}"."${this.name}"`;
  }

  /** Creates the table unless it exists; run by a command, never on connect. */
  async ensureTable(): Promise<void> {
    await this._query(
      undefined,
      `CREATE TABLE IF NOT EXISTS ${this.table} ` +
        '(key text PRIMARY KEY, value jsonb NOT NULL, cas text NOT NULL)',
    );
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const rows = await this._query<Row>(
      key,
      `SELECT key, value, cas FROM ${this.table} WHERE key = $1`,
      [key],
    );
    return rows[0] === undefined ? undefined : toRecord(rows[0]);
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    const rows = await this._query<Row>(
      undefined,
      `SELECT key, value, cas FROM ${this.table} WHERE key = ANY($1::text[])`,
      [[...keys]],
    );
    const byKey = new Map(rows.map((r) => [r.key, toRecord(r)]));
    return keys.map((k) => byKey.get(k));
  }

  protected async checkExists(key: string): Promise<boolean> {
    const rows = await this._query(key, `SELECT 1 FROM ${this.table} WHERE key = $1`, [key]);
    return rows.length > 0;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    const cas = newCas();
    const rows = await this._query(
      key,
      `INSERT INTO ${this.table} (key, value, cas) VALUES ($1, $2::jsonb, $3) ` +
        'ON CONFLICT (key) DO NOTHING RETURNING 1',
      [key, JSON.stringify(value), cas],
    );
    if (rows.length === 0) {
      throw new DocumentExistsError({ key, collection: this.name });
    }
    return cas;
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    const cas = newCas();
    const guard = options.cas === undefined ? '' : ' AND cas = $4';
    const rows = await this._query(
      key,
      `UPDATE ${this.table} SET value = $2::jsonb, cas = $3 WHERE key = $1${guard} RETURNING 1`,
      [key, JSON.stringify(value), cas, ...(options.cas === undefined ? [] : [options.cas])],
    );
    await this._matched(key, rows.length);
    return cas;
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    const cas = newCas();
    await this._query(
      key,
      `INSERT INTO ${this.table} (key, value, cas) VALUES ($1, $2::jsonb, $3) ` +
        'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, cas = EXCLUDED.cas',
      [key, JSON.stringify(value), cas],
    );
    return cas;
  }

  /** Reads the row locked, applies the patch and writes it back, in one transaction. */
  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    try {
      return await this._store.inTransaction(async (client) => {
        const found = await client.query<Row>(
          `SELECT key, value, cas FROM ${this.table} WHERE key = $1 FOR UPDATE`,
          [key],
        );
        const row = found.rows[0];
        if (row === undefined) {
          throw new DocumentMissingError({ key, collection: this.name });
        }
        if (options.cas !== undefined && options.cas !== row.cas) {
          throw new DocumentChangedError({ key, collection: this.name });
        }
        const cas = newCas();
        await client.query(`UPDATE ${this.table} SET value = $2::jsonb, cas = $3 WHERE key = $1`, [
          key,
          JSON.stringify(patched(row.value, patch)),
          cas,
        ]);
        return cas;
      });
    } catch (e) {
      throw this._store.mapError(e, { key, collection: this.name });
    }
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    const guard = options.cas === undefined ? '' : ' AND cas = $2';
    const rows = await this._query(
      key,
      `DELETE FROM ${this.table} WHERE key = $1${guard} RETURNING 1`,
      [key, ...(options.cas === undefined ? [] : [options.cas])],
    );
    await this._matched(key, rows.length);
  }

  /** A counter is a document `{ value }`; one statement adds to it, so it is atomic. */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    const rows = await this._query<{ n: number }>(
      key,
      `INSERT INTO ${this.table} AS d (key, value, cas) ` +
        "VALUES ($1, jsonb_build_object('value', $2::numeric), $4) ON CONFLICT (key) DO UPDATE " +
        "SET value = jsonb_set(d.value, '{value}', to_jsonb((d.value ->> 'value')::numeric + $3::numeric)), " +
        "cas = EXCLUDED.cas RETURNING d.value -> 'value' AS n",
      [key, initial, delta, newCas()],
    );
    return rows[0]?.n ?? initial;
  }

  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    const sql = new PostgresSql('d.value');
    const where = sql.where(query.where ?? []);
    const order = (query.orderBy ?? []).map((o) =>
      o.direction === 'asc'
        ? `${sql.path(o.path)} ASC NULLS FIRST`
        : `${sql.path(o.path)} DESC NULLS LAST`,
    );
    const statement = [
      `SELECT d.key, d.value, d.cas FROM ${this.table} AS d WHERE ${where}`,
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      query.limit === undefined ? '' : `LIMIT ${sql.number(query.limit)}`,
      query.offset === undefined ? '' : `OFFSET ${sql.number(query.offset)}`,
    ].join(' ');
    const rows = await this._query<Row>(undefined, statement, sql.parameters);
    return rows.map(toRecord);
  }

  protected async readCount(where: readonly DocumentWhere[]): Promise<number> {
    const sql = new PostgresSql('d.value');
    const statement = `SELECT count(*)::float8 AS n FROM ${this.table} AS d WHERE ${sql.where(where)}`;
    const rows = await this._query<{ n: number }>(undefined, statement, sql.parameters);
    return rows[0]?.n ?? 0;
  }

  protected async readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    // The groups that match, without the window; shared by the page and the total.
    const grouped = (sql: PostgresSql, select: string): string => {
      const having = (query.having ?? []).map((h) => {
        const value = query.values.find((v) => v.as === h.as);
        return value === undefined ? 'TRUE' : `(${sql.having(sql.aggregate(value), h)})`;
      });
      return [
        `SELECT ${select} FROM ${this.table} AS d WHERE ${sql.where(query.where ?? [])}`,
        query.groupBy.length > 0
          ? `GROUP BY ${query.groupBy.map((p) => sql.path(p)).join(', ')}`
          : '',
        having.length > 0 ? `HAVING ${having.join(' AND ')}` : '',
      ].join(' ');
    };
    const sql = new PostgresSql('d.value');
    const select = [
      ...query.groupBy.map((p, i) => `${sql.path(p)} AS g${String(i)}`),
      ...query.values.map((v, i) => `${sql.aggregate(v)} AS a${String(i)}`),
    ].join(', ');
    const order = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      const alias =
        at === -1 ? `a${String(query.values.findIndex((v) => v.as === o.by))}` : `g${String(at)}`;
      return o.direction === 'asc' ? `${alias} ASC NULLS FIRST` : `${alias} DESC NULLS LAST`;
    });
    const statement = [
      grouped(sql, select),
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      query.limit === undefined ? '' : `LIMIT ${sql.number(query.limit)}`,
      query.offset === undefined ? '' : `OFFSET ${sql.number(query.offset)}`,
    ].join(' ');
    const rows = await this._query(undefined, statement, sql.parameters);
    const countSql = new PostgresSql('d.value');
    // Without GROUP BY, an aggregate gives one group, also of no rows.
    const [total] = await this._query<{ n: number }>(
      undefined,
      `SELECT count(*)::float8 AS n FROM (${grouped(countSql, query.groupBy.length > 0 ? '1' : 'count(*)')}) AS t`,
      countSql.parameters,
    );
    return {
      groups: rows.map((r) => ({
        keys: query.groupBy.map((_p, i) => r[`g${String(i)}`] ?? null),
        values: Object.fromEntries(
          query.values.map((v, i) => {
            const value = r[`a${String(i)}`];
            return [v.as, typeof value === 'number' ? value : null];
          }),
        ),
      })),
      total: total?.n ?? 0,
    };
  }

  /**
   * An expression index on the paths, unique when asked; the conditions of a partial index are
   * written as literals. A document missing a field of a unique index has NULL there, which never
   * conflicts.
   */
  protected async writeIndex(index: DocumentIndex): Promise<void> {
    const sql = new PostgresSql('value', true);
    const fields = index.fields.map((f) => `(${sql.path(f)})`).join(', ');
    const where = sql.where(index.where ?? []);
    await this._query(
      undefined,
      `CREATE ${index.unique === true ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS "${index.name}" ON ${this.table} (${fields})` +
        (where === 'TRUE' ? '' : ` WHERE ${where}`),
    );
  }

  /**
   * Turns a write that matched nothing into the reason.
   * @throws {DocumentMissingError} When there is no document of the key.
   * @throws {DocumentChangedError} When there is one, with another CAS.
   */
  private async _matched(key: string, matched: number): Promise<void> {
    if (matched > 0) {
      return;
    }
    if (await this.checkExists(key)) {
      throw new DocumentChangedError({ key, collection: this.name });
    }
    throw new DocumentMissingError({ key, collection: this.name });
  }

  private async _query<R = Record<string, unknown>>(
    key: string | undefined,
    statement: string,
    parameters: readonly unknown[] = [],
  ): Promise<R[]> {
    try {
      const result = await this.native.query(statement, [...parameters]);
      return result.rows as R[];
    } catch (e) {
      throw this._store.mapError(e, {
        ...(key === undefined ? { store: this._store.name, op: 'query' } : { key }),
        collection: this.name,
      });
    }
  }
}

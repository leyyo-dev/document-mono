import { BaseError, config, DeveloperError } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  DocumentStore,
  DocumentUnavailableError,
  documentMatcher,
  type DocumentCapabilities,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentOrder,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentSelectTree,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
} from '@leyyo/document';
import {
  CosmosClient,
  type Container,
  type CosmosClientOptions,
  type Database,
} from '@azure/cosmos';
import { createHash } from 'node:crypto';
import { CosmosConfig } from './config/cosmos.config.ts';
import { BODY, CosmosSql } from './sql.ts';

/** The options of `.cosmos(...)`: the SDK's client options and the database of the containers. */
export interface CosmosOptions extends Partial<CosmosClientOptions> {
  /** The database; `COSMOS_DATABASE` when missing. */
  readonly database?: string;
}

/** Options a Cosmos DB setup collects, by setup method. */
export interface CosmosSetupOptions {
  readonly cosmos?: CosmosOptions;
}

/** The setup of `CosmosStore`: `.cosmos(...)`, `.attach()`. */
export class CosmosSetup extends DocumentSetup<CosmosStore, CosmosSetupOptions> {
  /** The SDK's client options (endpoint, key or credentials, ...) and the database. */
  cosmos(options: CosmosOptions): this {
    return this.set('cosmos', options);
  }
}

/** An item of a container: the id, the key, the body and what Cosmos DB adds. */
interface Item {
  readonly id: string;
  readonly k: string;
  readonly v: DocumentValue;
  readonly _etag?: string;
}

interface Connected {
  readonly client: CosmosClient;
  readonly database: Database;
}

// The longest id Cosmos DB takes, and the characters it refuses in one.
const MAX_ID_CHARS = 255;
const FORBIDDEN = /[/\\?#]/;
// Tries of a write guarded by the ETag it read, when the caller gave no CAS.
const MAX_TRIES = 5;
// The status codes of a store that could not answer now.
const UNAVAILABLE: ReadonlySet<number> = new Set([408, 429, 449, 500, 503]);

/**
 * The item id of a key: the key itself when Cosmos DB takes it as an id, otherwise `~` and the
 * SHA-256 of the key (ids are at most 255 characters, without `/ \ ? #`). The key is kept in `k`.
 */
export function idOf(key: string): string {
  if (
    key.length <= MAX_ID_CHARS &&
    !FORBIDDEN.test(key) &&
    !key.startsWith('~') &&
    key.trim() === key
  ) {
    return key;
  }
  return `~${createHash('sha256').update(key).digest('hex')}`;
}

/** The status code of an SDK error, or `undefined`. */
function statusOf(e: unknown): number | undefined {
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'number' ? code : undefined;
}

/** Turns an SDK error into the error of the document base; unknown ones stay as they are. */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  if (e instanceof BaseError) {
    return e;
  }
  const status = statusOf(e);
  if (status === 409) {
    return new DocumentExistsError(params);
  }
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  if (
    (status !== undefined && UNAVAILABLE.has(status)) ||
    (typeof code === 'string' &&
      ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'].includes(code))
  ) {
    return DocumentUnavailableError.from(e, params);
  }
  return e;
}

/** An item as a record. */
function toRecord(item: Item): DocumentRecord {
  return { key: item.k, value: item.v, ...(item._etag === undefined ? {} : { cas: item._etag }) };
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
 * A document store on Azure Cosmos DB, NoSQL API:
 * `CosmosStore.create('main').cosmos({ endpoint, key, database }).attach()`. Missing options come
 * from `COSMOS_*` when it connects. A collection is a container partitioned by `/id`, so every
 * document is a logical partition of its own: point reads and writes are cheap, but there are no
 * transactions across documents. The CAS is the item's ETag.
 */
export class CosmosStore extends DocumentStore<CosmosClient> {
  private readonly _options: CosmosOptions;
  private _connected: Connected | undefined;

  /** The setup of a Cosmos DB store. */
  static create(name?: string): CosmosSetup {
    return new CosmosSetup(name, (o, n) => new CosmosStore(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<CosmosSetupOptions>) {
    super('cosmos', name);
    this._options = options.cosmos ?? {};
  }

  /**
   * The SDK's client.
   * @throws {DeveloperError} `leyyo.document.cosmos.not-connected` before `connect`.
   */
  get native(): CosmosClient {
    return this.connected.client;
  }

  /**
   * The client and the database.
   * @throws {DeveloperError} `leyyo.document.cosmos.not-connected` before `connect`.
   */
  get connected(): Connected {
    if (this._connected === undefined) {
      throw new DeveloperError(
        'leyyo.document.cosmos.not-connected',
        'The Cosmos DB client exists once the store is connected',
        { store: this.name },
      );
    }
    return this._connected;
  }

  /**
   *
   */
  get isConnected(): boolean {
    return this._connected !== undefined;
  }

  /**
   * Transactions of Cosmos DB stay inside one partition key, which is one document here; unique
   * keys exist only as set when a container is made.
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: false, hasDateType: false };
  }

  /**
   * Creates the client and reads the account, so a store that cannot be reached fails here.
   * @throws {DeveloperError} `leyyo.document.cosmos.missing-options` when the endpoint or the
   * database is given neither in code nor in `COSMOS_*`.
   */
  async connect(): Promise<void> {
    if (this._connected !== undefined) {
      return;
    }
    const { database, ...options } = this._options;
    const section: Partial<CosmosConfig> =
      options.endpoint === undefined || database === undefined ? config.get(CosmosConfig) : {};
    const endpoint = options.endpoint ?? section.endpoint;
    const target = { endpoint, database: database ?? section.database };
    if (target.endpoint === undefined || target.database === undefined) {
      throw new DeveloperError(
        'leyyo.document.cosmos.missing-options',
        'Give the Cosmos DB endpoint and database in .cosmos({ endpoint, database }) or COSMOS_*',
        {
          store: this.name,
          missing: Object.keys(target).filter((k) => target[k as 'endpoint'] === undefined),
        },
      );
    }
    const key = options.key ?? section.key;
    const client = new CosmosClient({
      ...options,
      endpoint: target.endpoint,
      ...(key === undefined ? {} : { key }),
    });
    try {
      await client.getDatabaseAccount();
    } catch (e) {
      client.dispose();
      throw DocumentUnavailableError.from(e, { store: this.name, op: 'connect' });
    }
    this._connected = { client, database: client.database(target.database) };
  }

  /**
   *
   */
  close(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    connected?.client.dispose();
    return Promise.resolve();
  }

  /**
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  collection(name: string): CosmosCollection {
    return new CosmosCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.native.getDatabaseAccount();
    } catch (e) {
      throw mapError(e, { store: this.name, op: 'ping' });
    }
  }

  /**
   * Never called: the store reports no transactions, so the base refuses them first.
   * @throws {DeveloperError} `leyyo.document.no-transactions`.
   */
  protected runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    return Promise.reject(
      new DeveloperError(
        'leyyo.document.no-transactions',
        'This document store has no transactions',
        {
          store: this.name,
          work: work.name,
        },
      ),
    );
  }
}

/** A collection of `CosmosStore`: a container partitioned by `/id`. */
export class CosmosCollection extends DocumentCollection<Container> {
  private readonly _store: CosmosStore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  constructor(store: CosmosStore, name: string) {
    super(store, name);
    this._store = store;
  }

  /**
   *
   */
  get native(): Container {
    return this._store.connected.database.container(this.name);
  }

  /**
   * The same as `ensureCollection()`.
   * @deprecated Use `ensureCollection()`.
   */
  async ensureContainer(): Promise<void> {
    await this.ensureCollection();
  }

  /** Creates the database and the container (partitioned by `/id`) unless they exist. */
  protected override async writeCollection(): Promise<void> {
    const { client, database } = this._store.connected;
    await this._call(undefined, async () => {
      await client.databases.createIfNotExists({ id: database.id });
      await database.containers.createIfNotExists({
        id: this.name,
        partitionKey: { paths: ['/id'] },
      });
    });
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const id = idOf(key);
    const found = await this._call(key, () => this.native.item(id, id).read<Item>());
    return found.resource === undefined ? undefined : toRecord(found.resource);
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return Promise.all(keys.map((k) => this.readOne(k)));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return (await this.readOne(key)) !== undefined;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    const written = await this._call(key, () => this.native.items.create(this._item(key, value)));
    return written.etag;
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._replace(key, value, options.cas);
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    const written = await this._call(key, () => this.native.items.upsert(this._item(key, value)));
    return written.etag;
  }

  /** Reads the document, applies the patch and replaces it under the ETag it read. */
  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    for (let attempt = 1; ; attempt++) {
      const found = await this.readOne(key);
      if (found === undefined) {
        throw new DocumentMissingError({ key, collection: this.name });
      }
      if (options.cas !== undefined && options.cas !== found.cas) {
        throw new DocumentChangedError({ key, collection: this.name });
      }
      try {
        return await this._replace(key, patched(found.value, patch), found.cas ?? '');
      } catch (e) {
        // Changed in between: read again, unless the caller gave the CAS.
        if (
          !(e instanceof DocumentChangedError) ||
          options.cas !== undefined ||
          attempt >= MAX_TRIES
        ) {
          throw e;
        }
      }
    }
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    const id = idOf(key);
    try {
      await this.native.item(id, id).delete(this._ifMatch(options.cas));
    } catch (e) {
      throw this._failed(e, key);
    }
  }

  /** A counter is a document `{ value }`, added to by a patch (`incr`), so it is atomic. */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    const id = idOf(key);
    for (;;) {
      try {
        const patched = await this.native
          .item(id, id)
          .patch<Item>([{ op: 'incr', path: `/${BODY}/value`, value: delta }]);
        return (patched.resource?.v as { value: number }).value;
      } catch (e) {
        if (statusOf(e) !== 404) {
          throw mapError(e, { key, collection: this.name });
        }
      }
      try {
        await this.native.items.create(this._item(key, { value: initial }));
        return initial;
      } catch (e) {
        // Another caller made the counter first: add to it.
        if (statusOf(e) !== 409) {
          throw mapError(e, { key, collection: this.name });
        }
      }
    }
  }

  /**
   * Cosmos DB sorts by one property without a composite index, and leaves out items that lack it;
   * so it sorts only by one path that a native condition has (which leaves them out too).
   */
  protected override canOrder(
    orderBy: readonly DocumentOrder[],
    native: readonly DocumentWhere[],
  ): boolean {
    if (orderBy.length === 0) {
      return true;
    }
    const [order] = orderBy;
    return (
      orderBy.length === 1 &&
      native.some((w) => !('any' in w) && w.path === order?.path && w.op !== 'undefined')
    );
  }

  /** Cosmos DB has no HAVING and sorts no groups: the base groups a scan. */
  protected override canGroup(): boolean {
    return false;
  }

  /**
   * The documents of the conditions, page by page.
   * @yields {DocumentRecord} Each document that matches them.
   */
  protected override async *scan(native: readonly DocumentWhere[]): AsyncIterable<DocumentRecord> {
    const sql = new CosmosSql();
    const query = {
      query: `SELECT * FROM c WHERE ${sql.where(native)}`,
      parameters: sql.parameters,
    };
    const pages = this.native.items.query<Item>(query).getAsyncIterator();
    for await (const page of this._pages(pages)) {
      for (const item of page) {
        yield toRecord(item);
      }
    }
  }

  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    if (query.limit === 0) {
      return [];
    }
    const sql = new CosmosSql();
    const order = (query.orderBy ?? []).map(
      (o) => `${sql.path(o.path)} ${o.direction.toUpperCase()}`,
    );
    const isWindowed = query.offset !== undefined || query.limit !== undefined;
    const statement = [
      `SELECT ${query.select === undefined ? '*' : `c.id, c.k, c._etag, ${this._selected(sql, query.select)} AS ${BODY}`} FROM c WHERE ${sql.where(query.where ?? [])}`,
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      // Cosmos DB takes OFFSET only with LIMIT.
      isWindowed
        ? `OFFSET ${sql.value(query.offset ?? 0)} LIMIT ${sql.value(query.limit ?? 2_147_483_647)}`
        : '',
    ].join(' ');
    const found = await this._call(undefined, () =>
      this.native.items.query<Item>({ query: statement, parameters: sql.parameters }).fetchAll(),
    );
    return found.resources.map(toRecord);
  }

  protected async readCount(where: readonly DocumentWhere[]): Promise<number> {
    const sql = new CosmosSql();
    const statement = `SELECT VALUE COUNT(1) FROM c WHERE ${sql.where(where)}`;
    const found = await this._call(undefined, () =>
      this.native.items.query<number>({ query: statement, parameters: sql.parameters }).fetchAll(),
    );
    return found.resources.reduce((a, b) => a + b, 0);
  }

  /**
   * Never called: `canGroup` sends every query of groups to the base.
   * @throws {DeveloperError} `leyyo.document.cosmos.no-groups`.
   */
  protected readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    return Promise.reject(
      new DeveloperError(
        'leyyo.document.cosmos.no-groups',
        'Cosmos DB groups are run by the base',
        {
          collection: this.name,
          groupBy: query.groupBy,
        },
      ),
    );
  }

  /**
   * Creates nothing: Cosmos DB indexes every path of a container by default. Composite indexes
   * (for sorts by several paths) are set on the container's indexing policy, by a command.
   */
  protected writeIndex(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * The selected paths as an object: `{"o": {"k": c["v"]["o"]["k"]}}`. A missing path is left out
   * of it; an object left empty is removed by the base's projection.
   */
  private _selected(sql: CosmosSql, select: readonly string[]): string {
    const object = (tree: DocumentSelectTree, prefix: string): string =>
      `{${Object.entries(tree)
        .map(([key, node]) => {
          const path = `${prefix}${key}`;
          return `"${key}": ${node === true ? sql.path(path) : object(node, `${path}.`)}`;
        })
        .join(', ')}}`;
    return object(documentMatcher.selectTree(select), '');
  }

  /** The item of a document. */
  private _item(key: string, value: DocumentValue): Item {
    return { id: idOf(key), k: key, [BODY]: value };
  }

  /** Replaces the whole body of an existing document, under an ETag when one is given. */
  private async _replace(
    key: string,
    value: DocumentValue,
    cas: string | undefined,
  ): Promise<string | undefined> {
    const id = idOf(key);
    try {
      const written = await this.native
        .item(id, id)
        .replace(this._item(key, value), this._ifMatch(cas));
      return written.etag;
    } catch (e) {
      throw this._failed(e, key);
    }
  }

  private _ifMatch(cas: string | undefined): {
    accessCondition?: { type: string; condition: string };
  } {
    return cas === undefined ? {} : { accessCondition: { type: 'IfMatch', condition: cas } };
  }

  /** Why a guarded write failed: missing (404) or changed (412). */
  private _failed(e: unknown, key: string): unknown {
    const params = { key, collection: this.name };
    const status = statusOf(e);
    if (status === 404) {
      return new DocumentMissingError(params);
    }
    if (status === 412) {
      return new DocumentChangedError(params);
    }
    return mapError(e, params);
  }

  /**
   * The pages of a query, its errors mapped.
   * @yields {Item[]} The items of each page.
   */
  private async *_pages(pages: AsyncIterable<{ resources: Item[] }>): AsyncIterable<Item[]> {
    try {
      for await (const page of pages) {
        yield page.resources;
      }
    } catch (e) {
      throw mapError(e, { store: this._store.name, collection: this.name, op: 'query' });
    }
  }

  private async _call<T>(key: string | undefined, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw mapError(e, {
        ...(key === undefined ? { store: this._store.name, op: 'query' } : { key }),
        collection: this.name,
      });
    }
  }
}

import { BaseError, config, DeveloperError } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  DocumentStore,
  DocumentStoreError,
  DocumentUnavailableError,
  BufferedTransaction,
  documentMatcher,
  type BufferedRead,
  type BufferedWrite,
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
  type Item as CosmosItem,
  type JSONObject,
  type OperationInput,
  type OperationResponse,
} from '@azure/cosmos';
import { createHash } from 'node:crypto';
import { CosmosConfig } from './config/cosmos.config.ts';
import { BODY, CosmosSql } from './sql.ts';

/**
 * The options of `.cosmos(...)`: the SDK's client options, the database and the container of the
 * store.
 */
export interface CosmosOptions extends Partial<CosmosClientOptions> {
  /** The database; `COSMOS_DATABASE` when missing. */
  readonly database?: string;
  /** The container of every collection; `COSMOS_CONTAINER`, else `documents`, when missing. */
  readonly container?: string;
}

/**
 * The partition key value of a document, from its collection and key. Documents of one value
 * share a logical partition (at most 20 GB), and a transaction stays inside one value.
 */
export type CosmosPartitioner = (collection: string, key: string) => string;

/** Options a Cosmos DB setup collects, by setup method. */
export interface CosmosSetupOptions {
  readonly cosmos?: CosmosOptions;
  readonly partitioner?: CosmosPartitioner;
}

/** The setup of `CosmosStore`: `.cosmos(...)`, `.partitioner(...)`, `.attach()`. */
export class CosmosSetup extends DocumentSetup<CosmosStore, CosmosSetupOptions> {
  /** The SDK's client options (endpoint, key or credentials, ...), the database and the container. */
  cosmos(options: CosmosOptions): this {
    return this.set('cosmos', options);
  }

  /**
   * The partition key value of each document; one value for every document (`_`) when missing.
   * It must give the same value for a key every time.
   */
  partitioner(partitioner: CosmosPartitioner): this {
    return this.set('partitioner', partitioner);
  }
}

/** An item of the container: the id, the partition, the collection, the key and the body. */
interface Item {
  readonly id: string;
  readonly pk: string;
  readonly c: string;
  readonly k: string;
  readonly v: DocumentValue;
  readonly _etag?: string;
}

interface Connected {
  readonly client: CosmosClient;
  readonly database: Database;
  readonly container: Container;
}

/** An operation of a transaction's batch, with what it is about. */
interface BatchStep {
  readonly operation: OperationInput;
  readonly pk: string;
  readonly collection: string;
  readonly key: string;
  /** Whether it only checks a document read and not written. */
  readonly isCheck: boolean;
}

/** The partition key value of every document when the setup gives no partitioner. */
export const COSMOS_DEFAULT_PARTITION = '_';
// The container of a store when neither the code nor `COSMOS_CONTAINER` names one.
const DEFAULT_CONTAINER = 'documents';
// The most operations Cosmos DB takes in one transactional batch.
const MAX_BATCH_OPERATIONS = 100;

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

/** The id of a document in the shared container: its collection and key (`orders:o1`), see `idOf`. */
export function itemIdOf(collection: string, key: string): string {
  return idOf(`${collection}:${key}`);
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

/** An item as the SDK's JSON: a document body holds JSON values only. */
function toJson(item: Item): JSONObject {
  return item as unknown as JSONObject;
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
 * from `COSMOS_*` when it connects. Every collection of the store lives in one container
 * partitioned by `/pk`; the partitioner of the setup gives each document its value. A transaction
 * is one transactional batch: it may span collections, but only documents of one partition key
 * value. The CAS is the item's ETag.
 */
export class CosmosStore extends DocumentStore<CosmosClient> {
  private readonly _options: CosmosOptions;
  private readonly _partitioner: CosmosPartitioner;
  private _connected: Connected | undefined;

  /** The setup of a Cosmos DB store. */
  static create(name?: string): CosmosSetup {
    return new CosmosSetup(name, (o, n) => new CosmosStore(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<CosmosSetupOptions>) {
    super('cosmos', name);
    this._options = options.cosmos ?? {};
    this._partitioner = options.partitioner ?? (() => COSMOS_DEFAULT_PARTITION);
  }

  /**
   * The SDK's client.
   * @throws {DeveloperError} `leyyo.document.cosmos.not-connected` before `connect`.
   */
  get native(): CosmosClient {
    return this.connected.client;
  }

  /**
   * The partition key value of a document.
   * @throws {DeveloperError} `leyyo.document.cosmos.invalid-partition` when the partitioner gives
   * no string or an empty one.
   */
  partitionOf(collection: string, key: string): string {
    const pk: unknown = this._partitioner(collection, key);
    if (typeof pk !== 'string' || pk === '') {
      throw new DeveloperError(
        'leyyo.document.cosmos.invalid-partition',
        'The partitioner of a Cosmos DB store gives a string that is not empty',
        { store: this.name, collection, key },
      );
    }
    return pk;
  }

  /**
   * The client, the database and the container.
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
   * Transactions are transactional batches, inside one partition key value; unique keys exist
   * only as set when a container is made.
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: true, hasDateType: false };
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
    const { container, ...rest } = options;
    const section: Partial<CosmosConfig> =
      rest.endpoint === undefined || database === undefined || container === undefined
        ? config.get(CosmosConfig)
        : {};
    const endpoint = rest.endpoint ?? section.endpoint;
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
    const key = rest.key ?? section.key;
    const client = new CosmosClient({
      ...rest,
      endpoint: target.endpoint,
      ...(key === undefined ? {} : { key }),
    });
    try {
      await client.getDatabaseAccount();
    } catch (e) {
      client.dispose();
      throw DocumentUnavailableError.from(e, { store: this.name, op: 'connect' });
    }
    const db = client.database(target.database);
    this._connected = {
      client,
      database: db,
      container: db.container(container ?? section.container ?? DEFAULT_CONTAINER),
    };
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
   * Runs the work on a `BufferedTransaction` and commits its writes as one transactional batch:
   * an insert is a create, a replace or remove goes under the ETag it read, and a document read
   * and not written is checked under its ETag (`_checkStep`, which changes its ETag). A document
   * missing when read is not checked.
   * @throws {DeveloperError} `leyyo.document.cosmos.cross-partition` when the documents have more
   * than one partition key value; `leyyo.document.cosmos.transaction-too-large` past 100
   * documents; `leyyo.document.cosmos.foreign-collection` for a collection of another store.
   * @throws {DocumentExistsError} When an inserted key is taken.
   * @throws {DocumentChangedError} When a document read changed or was removed.
   * @throws {DocumentMissingError} When a document to replace or remove is missing.
   */
  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    // Point reads of one client are consistent with its own writes (session consistency).
    const tx = new BufferedTransaction((c, k) => c.get(k));
    const result = await work(tx);
    const writes = tx.writes;
    if (writes.length === 0) {
      return result;
    }
    const steps = [
      ...writes.map((w) => this._writeStep(w)),
      ...tx.reads.filter((r) => r.isFound).map((r) => this._checkStep(r)),
    ];
    const partitions = [...new Set(steps.map((s) => s.pk))];
    if (partitions.length > 1) {
      throw new DeveloperError(
        'leyyo.document.cosmos.cross-partition',
        'A Cosmos DB transaction holds documents of one partition key value only',
        { store: this.name, partitions },
      );
    }
    if (steps.length > MAX_BATCH_OPERATIONS) {
      throw new DeveloperError(
        'leyyo.document.cosmos.transaction-too-large',
        `A Cosmos DB transaction holds at most ${String(MAX_BATCH_OPERATIONS)} documents`,
        { store: this.name, documents: steps.length },
      );
    }
    await this._batch(steps, partitions[0] ?? COSMOS_DEFAULT_PARTITION);
    return result;
  }

  /** Sends the batch and turns the failed operation into the error of the base. */
  private async _batch(steps: readonly BatchStep[], pk: string): Promise<void> {
    let results: OperationResponse[];
    try {
      const response = await this.connected.container.items.batch(
        steps.map((s) => s.operation),
        pk,
      );
      results = response.result ?? [];
    } catch (e) {
      // The SDK wraps the failure of the request; its cause has the status.
      const cause: unknown = e instanceof Error && e.cause !== undefined ? e.cause : e;
      throw this._batchFailed(steps, statusOf(cause), cause);
    }
    // A failed batch answers every operation: the failed one with its status, the rest with 424.
    const index = results.findIndex((r) => r.statusCode >= 300 && r.statusCode !== 424);
    if (index >= 0) {
      throw this._batchFailed(steps, results[index]?.statusCode, undefined, steps[index]);
    }
  }

  /** The error of a failed batch: of its failed step when known. */
  private _batchFailed(
    steps: readonly BatchStep[],
    status: number | undefined,
    cause: unknown,
    step?: BatchStep,
  ): unknown {
    const params = {
      store: this.name,
      ...(step === undefined ? {} : { key: step.key, collection: step.collection }),
    };
    if (status === 409) {
      return new DocumentExistsError(params);
    }
    if (status === 412 || (status === 404 && step?.isCheck === true)) {
      return new DocumentChangedError(params);
    }
    if (status === 404) {
      return new DocumentMissingError(params);
    }
    if (status === 413) {
      return new DeveloperError(
        'leyyo.document.cosmos.transaction-too-large',
        'A Cosmos DB transaction holds at most 2 MB',
        { store: this.name, documents: steps.length },
      );
    }
    if (cause === undefined) {
      return new DocumentStoreError({ ...params, op: 'transaction', status });
    }
    return mapError(cause, { ...params, op: 'transaction' });
  }

  /** The operation of a write. */
  private _writeStep(write: BufferedWrite): BatchStep {
    const collection = this._own(write.collection);
    const pk = this.partitionOf(collection.name, write.key);
    const id = itemIdOf(collection.name, write.key);
    const base = { pk, collection: collection.name, key: write.key, isCheck: false };
    if (write.op === 'insert') {
      return {
        ...base,
        operation: {
          operationType: 'Create' as const,
          resourceBody: toJson(collection.itemOf(write.key, write.value ?? {})),
        },
      };
    }
    const ifMatch = write.cas === undefined ? {} : { ifMatch: write.cas };
    if (write.op === 'replace') {
      return {
        ...base,
        operation: {
          operationType: 'Replace' as const,
          id,
          resourceBody: toJson(collection.itemOf(write.key, write.value ?? {})),
          ...ifMatch,
        },
      };
    }
    // The SDK's type has no ETag on a delete, but the batch takes it (checked on the emulator).
    const remove = { operationType: 'Delete', id, ...ifMatch } as const;
    return { ...base, operation: remove };
  }

  /**
   * The operation that checks a document read and not written: a patch under its ETag that sets
   * `k` to the key it has. A batch ignores the ETag of a read, so the check is a write: the body
   * stays, the ETag changes.
   */
  private _checkStep(read: BufferedRead): BatchStep {
    const collection = this._own(read.collection);
    const pk = this.partitionOf(collection.name, read.key);
    return {
      operation: {
        operationType: 'Patch' as const,
        id: itemIdOf(collection.name, read.key),
        resourceBody: { operations: [{ op: 'set', path: '/k', value: read.key }] },
        ...(read.cas === undefined ? {} : { ifMatch: read.cas }),
      },
      pk,
      collection: collection.name,
      key: read.key,
      isCheck: true,
    };
  }

  /** A collection of this store. */
  private _own(collection: DocumentCollection): CosmosCollection {
    if (!(collection instanceof CosmosCollection) || collection.store !== this) {
      throw new DeveloperError(
        'leyyo.document.cosmos.foreign-collection',
        'A transaction writes only collections of its own store',
        { store: this.name, collection: collection.name },
      );
    }
    return collection;
  }
}

/**
 * A collection of `CosmosStore`: the items of the store's container whose `c` is its name, each
 * in the partition the store's partitioner gives it.
 */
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

  /** The container of the store, shared by all its collections. */
  get native(): Container {
    return this._store.connected.container;
  }

  /**
   * The same as `ensureCollection()`.
   * @deprecated Use `ensureCollection()`.
   */
  async ensureContainer(): Promise<void> {
    await this.ensureCollection();
  }

  /**
   * The item of a document.
   * @throws {DeveloperError} `leyyo.document.cosmos.invalid-partition`.
   */
  itemOf(key: string, value: DocumentValue): Item {
    return {
      id: itemIdOf(this.name, key),
      pk: this._store.partitionOf(this.name, key),
      c: this.name,
      k: key,
      [BODY]: value,
    };
  }

  /** Creates the database and the store's container (partitioned by `/pk`) unless they exist. */
  protected override async writeCollection(): Promise<void> {
    const { client, database, container } = this._store.connected;
    await this._call(undefined, async () => {
      await client.databases.createIfNotExists({ id: database.id });
      await database.containers.createIfNotExists({
        id: container.id,
        partitionKey: { paths: ['/pk'] },
      });
    });
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const found = await this._call(key, () => this._native(key).read<Item>());
    return found.resource === undefined ? undefined : toRecord(found.resource);
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return Promise.all(keys.map((k) => this.readOne(k)));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return (await this.readOne(key)) !== undefined;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    const written = await this._call(key, () => this.native.items.create(this.itemOf(key, value)));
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
    const written = await this._call(key, () => this.native.items.upsert(this.itemOf(key, value)));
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
    try {
      await this._native(key).delete(this._ifMatch(options.cas));
    } catch (e) {
      throw this._failed(e, key);
    }
  }

  /** A counter is a document `{ value }`, added to by a patch (`incr`), so it is atomic. */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    for (;;) {
      try {
        const patched = await this._native(key).patch<Item>([
          { op: 'incr', path: `/${BODY}/value`, value: delta },
        ]);
        return (patched.resource?.v as { value: number }).value;
      } catch (e) {
        if (statusOf(e) !== 404) {
          throw mapError(e, { key, collection: this.name });
        }
      }
      try {
        await this.native.items.create(this.itemOf(key, { value: initial }));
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
      query: `SELECT * FROM c WHERE ${this._scope(sql)} AND ${sql.where(native)}`,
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
    const scope = this._scope(sql);
    const order = (query.orderBy ?? []).map(
      (o) => `${sql.path(o.path)} ${o.direction.toUpperCase()}`,
    );
    const isWindowed = query.offset !== undefined || query.limit !== undefined;
    const statement = [
      `SELECT ${query.select === undefined ? '*' : `c.id, c.k, c._etag, ${this._selected(sql, query.select)} AS ${BODY}`} FROM c WHERE ${scope} AND ${sql.where(query.where ?? [])}`,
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
    const statement = `SELECT VALUE COUNT(1) FROM c WHERE ${this._scope(sql)} AND ${sql.where(where)}`;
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

  /** The condition that keeps a query to this collection. */
  private _scope(sql: CosmosSql): string {
    return `c.c = ${sql.value(this.name)}`;
  }

  /** The SDK's item of a key, in its partition. */
  private _native(key: string): CosmosItem {
    return this.native.item(itemIdOf(this.name, key), this._store.partitionOf(this.name, key));
  }

  /** Replaces the whole body of an existing document, under an ETag when one is given. */
  private async _replace(
    key: string,
    value: DocumentValue,
    cas: string | undefined,
  ): Promise<string | undefined> {
    try {
      const written = await this._native(key).replace(this.itemOf(key, value), this._ifMatch(cas));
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

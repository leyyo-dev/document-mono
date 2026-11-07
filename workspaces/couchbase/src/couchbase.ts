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
  type DocumentSelectTree,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentWhere,
  type DocumentIndex,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWriteOptions,
} from '@leyyo/document';
import couchbase from 'couchbase';
import type {
  Bucket,
  Cluster,
  Collection,
  ConnectOptions,
  Scope,
  TransactionAttemptContext,
  TransactionGetResult,
} from 'couchbase';
import { CouchbaseConfig } from './config/couchbase.config.ts';
import { CouchbaseSql } from './sql.ts';

/** The options of `.couchbase(...)`: the SDK's connect options and where the collections live. */
export interface CouchbaseOptions extends ConnectOptions {
  /** The connection string; `COUCHBASE_URL` when missing. */
  readonly url?: string;
  /** The bucket; `COUCHBASE_BUCKET` when missing. */
  readonly bucket?: string;
  /** The scope; `COUCHBASE_SCOPE` (`_default`) when missing. */
  readonly scope?: string;
  /**
   * Durability of transactions; `none` by default, which suits a single node. Use `majority` on
   * a cluster with replicas.
   */
  readonly durability?: couchbase.DurabilityLevel;
}

/** Options a Couchbase setup collects, by setup method. */
export interface CouchbaseSetupOptions {
  readonly couchbase?: CouchbaseOptions;
}

/** The setup of `CouchbaseStore`: `.couchbase(...)`, `.attach()`. */
export class CouchbaseSetup extends DocumentSetup<CouchbaseStore, CouchbaseSetupOptions> {
  /** The SDK's connect options and the bucket and scope of the collections. */
  couchbase(options: CouchbaseOptions): this {
    return this.set('couchbase', options);
  }
}

interface Connected {
  readonly cluster: Cluster;
  readonly bucket: Bucket;
  readonly scope: Scope;
}

const UNAVAILABLE = [
  couchbase.TimeoutError,
  couchbase.AmbiguousTimeoutError,
  couchbase.UnambiguousTimeoutError,
  couchbase.ServiceNotAvailableError,
  couchbase.RequestCanceledError,
  couchbase.TemporaryFailureError,
];

// How often, and how far apart, a new collection is asked whether it takes requests.
const READY_TRIES = 40;
const READY_WAIT_MS = 250;

/** Turns an SDK error into the error of the document base; unknown ones stay as they are. */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  if (e instanceof couchbase.DocumentNotFoundError) {
    return new DocumentMissingError(params);
  }
  if (e instanceof couchbase.DocumentExistsError) {
    return new DocumentExistsError(params);
  }
  if (e instanceof couchbase.CasMismatchError) {
    return new DocumentChangedError(params);
  }
  if (UNAVAILABLE.some((cls) => e instanceof cls)) {
    return DocumentUnavailableError.from(e, params);
  }
  return e;
}

/**
 * A document store on Couchbase: `CouchbaseStore.create('main').couchbase({ bucket }).attach()`.
 * Missing options come from `COUCHBASE_*` when it connects. Collections must exist; they are
 * created by a command, like the indexes.
 */
export class CouchbaseStore extends DocumentStore<Cluster> {
  private readonly _options: CouchbaseOptions;
  private _connected: Connected | undefined;

  /** The setup of a Couchbase store. */
  static create(name?: string): CouchbaseSetup {
    return new CouchbaseSetup(name, (o, n) => new CouchbaseStore(n, o));
  }

  protected constructor(name: string | undefined, options: Readonly<CouchbaseSetupOptions>) {
    super('couchbase', name);
    this._options = options.couchbase ?? {};
  }

  /**
   * The SDK's cluster.
   * @throws {DeveloperError} `leyyo.document.couchbase.not-connected` before `connect`.
   */
  get native(): Cluster {
    return this.connected.cluster;
  }

  /**
   * The cluster, bucket and scope.
   * @throws {DeveloperError} `leyyo.document.couchbase.not-connected` before `connect`.
   */
  get connected(): Connected {
    if (this._connected === undefined) {
      throw new DeveloperError(
        'leyyo.document.couchbase.not-connected',
        'The Couchbase cluster exists once the store is connected',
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
   *
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: true, hasDateType: false };
  }

  /**
   * Connects to the cluster and opens the bucket.
   * @throws {DeveloperError} `leyyo.document.couchbase.missing-options` when the URL or the
   * bucket is given neither in code nor in `COUCHBASE_*`.
   */
  async connect(): Promise<void> {
    if (this._connected !== undefined) {
      return;
    }
    const { url, bucket, scope, ...rest } = this._options;
    // Durability is for transactions; the rest goes to the SDK's connect.
    const connect: ConnectOptions = { ...rest };
    delete (connect as { durability?: unknown }).durability;
    // The section is read only for what the code leaves out, so a store set up fully in code
    // needs no COUCHBASE_* keys.
    const isComplete = [url, bucket, scope, connect.username, connect.password].every(
      (v) => v !== undefined,
    );
    const section: Partial<CouchbaseConfig> = isComplete ? {} : config.get(CouchbaseConfig);
    const target = { url: url ?? section.url, bucket: bucket ?? section.bucket };
    if (target.url === undefined || target.bucket === undefined) {
      throw new DeveloperError(
        'leyyo.document.couchbase.missing-options',
        'Give the Couchbase URL and bucket in .couchbase({ url, bucket }) or COUCHBASE_*',
        {
          store: this.name,
          missing: Object.keys(target).filter((k) => target[k as 'url'] === undefined),
        },
      );
    }
    try {
      const cluster = await couchbase.connect(target.url, {
        ...connect,
        ...(connect.username === undefined && section.username !== undefined
          ? { username: section.username }
          : {}),
        ...(connect.password === undefined && section.password !== undefined
          ? { password: section.password }
          : {}),
      });
      const opened = cluster.bucket(target.bucket);
      this._connected = {
        cluster,
        bucket: opened,
        scope: opened.scope(scope ?? section.scope ?? '_default'),
      };
    } catch (e) {
      throw DocumentUnavailableError.from(e, { store: this.name, op: 'connect' });
    }
  }

  /**
   *
   */
  async close(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    await connected?.cluster.close();
  }

  /**
   *
   */
  collection(name: string): CouchbaseCollection {
    return new CouchbaseCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.connected.bucket.ping();
    } catch (e) {
      throw mapError(e, { store: this.name, op: 'ping' });
    }
  }

  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    let result: T | undefined;
    try {
      await this.native.transactions().run(
        async (ctx) => {
          result = await work(new CouchbaseTransaction(ctx));
        },
        { durabilityLevel: this._options.durability ?? couchbase.DurabilityLevel.None },
      );
    } catch (e) {
      const cause = (e as { cause?: unknown }).cause;
      throw cause instanceof BaseError
        ? cause
        : mapError(e, { store: this.name, op: 'transaction' });
    }
    return result as T;
  }
}

/** The work of a Couchbase transaction. */
class CouchbaseTransaction implements DocumentTransaction {
  private readonly _ctx: TransactionAttemptContext;
  private readonly _reads = new WeakMap<DocumentRecord, TransactionGetResult>();

  constructor(ctx: TransactionAttemptContext) {
    this._ctx = ctx;
  }

  async get(collection: DocumentCollection, key: string): Promise<DocumentRecord | undefined> {
    let found: TransactionGetResult;
    try {
      found = await this._ctx.get(this._native(collection), key);
    } catch (e) {
      if (e instanceof couchbase.DocumentNotFoundError) {
        return undefined;
      }
      throw mapError(e, { key, collection: collection.name });
    }
    const record: DocumentRecord = { key, value: found.content as DocumentValue };
    this._reads.set(record, found);
    return record;
  }

  async insert(collection: DocumentCollection, key: string, value: DocumentValue): Promise<void> {
    try {
      await this._ctx.insert(this._native(collection), key, value);
    } catch (e) {
      throw mapError(e, { key, collection: collection.name });
    }
  }

  async replace(
    collection: DocumentCollection,
    record: DocumentRecord,
    value: DocumentValue,
  ): Promise<void> {
    await this._ctx.replace(this._read(collection, record), value);
  }

  async remove(collection: DocumentCollection, record: DocumentRecord): Promise<void> {
    await this._ctx.remove(this._read(collection, record));
  }

  private _native(collection: DocumentCollection): Collection {
    return (collection as CouchbaseCollection).native;
  }

  private _read(collection: DocumentCollection, record: DocumentRecord): TransactionGetResult {
    const found = this._reads.get(record);
    if (found === undefined) {
      throw new DeveloperError(
        'leyyo.document.couchbase.not-read',
        'A transaction replaces or removes only records it read itself',
        { key: record.key, collection: collection.name },
      );
    }
    return found;
  }
}

/** A collection of `CouchbaseStore`. */
export class CouchbaseCollection extends DocumentCollection<Collection> {
  private readonly _store: CouchbaseStore;

  /** Takes the store and the name. */
  constructor(store: CouchbaseStore, name: string) {
    super(store, name);
    this._store = store;
  }

  /**
   *
   */
  get native(): Collection {
    return this._store.connected.scope.collection(this.name);
  }

  /** `` `bucket`.`scope`.`collection` ``. */
  get keyspace(): string {
    const { bucket, scope } = this._store.connected;
    return [bucket.name, scope.name, this.name].map((s) => `\`${s}\``).join('.');
  }

  /**
   * Creates the collection in the store's scope unless it exists, and waits until it takes
   * requests (a new collection needs a moment). Queries need an index; `ensureIndex` makes them.
   */
  protected override async writeCollection(): Promise<void> {
    const { bucket, scope } = this._store.connected;
    try {
      await bucket.collections().createCollection(this.name, scope.name);
    } catch (e) {
      if (!(e instanceof couchbase.CollectionExistsError)) {
        throw mapError(e, {
          store: this._store.name,
          collection: this.name,
          op: 'ensureCollection',
        });
      }
    }
    for (let attempt = 1; ; attempt++) {
      try {
        await this.native.exists('leyyo_probe');
        return;
      } catch (e) {
        if (attempt >= READY_TRIES) {
          throw mapError(e, {
            store: this._store.name,
            collection: this.name,
            op: 'ensureCollection',
          });
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, READY_WAIT_MS);
        });
      }
    }
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    try {
      const found = await this.native.get(key);
      return { key, value: found.content as DocumentValue, cas: found.cas.toString() };
    } catch (e) {
      if (e instanceof couchbase.DocumentNotFoundError) {
        return undefined;
      }
      throw this._error(e, key);
    }
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return Promise.all(keys.map((k) => this.readOne(k)));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return this._call(key, async () => (await this.native.exists(key)).exists);
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._call(key, async () => (await this.native.insert(key, value)).cas.toString());
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._call(key, async () =>
      (await this.native.replace(key, value, this._cas(options))).cas.toString(),
    );
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._call(key, async () => (await this.native.upsert(key, value)).cas.toString());
  }

  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    const unset = patch.unset ?? [];
    return this._call(key, async () => {
      // A removed path that is missing fails the whole sub-document call, so only the existing
      // ones are removed, under the CAS of the lookup.
      const looked = await this.native.lookupIn(key, [
        couchbase.LookupInSpec.get(couchbase.LookupInMacro.Cas),
        ...unset.map((p) => couchbase.LookupInSpec.exists(p)),
      ]);
      const specs = [
        ...Object.entries(patch.set ?? {}).map(([p, v]) =>
          couchbase.MutateInSpec.upsert(p, v, { createPath: true }),
        ),
        ...unset
          .filter((_p, i) => looked.content[i + 1]?.value === true)
          .map((p) => couchbase.MutateInSpec.remove(p)),
      ];
      const cas = options.cas ?? looked.cas.toString();
      if (specs.length === 0) {
        if (options.cas !== undefined && options.cas !== looked.cas.toString()) {
          throw new DocumentChangedError({ key, collection: this.name });
        }
        return cas;
      }
      return (await this.native.mutateIn(key, specs, { cas })).cas.toString();
    });
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    await this._call(key, () => this.native.remove(key, this._cas(options)));
  }

  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    return this._call(
      key,
      async () => (await this.native.binary().increment(key, delta, { initial })).value,
    );
  }

  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    const sql = new CouchbaseSql('d');
    const order = (query.orderBy ?? []).map(
      (o) => `${sql.path(o.path)} ${o.direction.toUpperCase()}`,
    );
    const statement = [
      `SELECT META(d).id AS k, ${query.select === undefined ? 'd' : this._selected(sql, query.select)} AS v FROM ${this.keyspace} AS d WHERE ${sql.where(query.where ?? [])}`,
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      query.limit === undefined ? '' : `LIMIT ${sql.value(query.limit)}`,
      query.offset === undefined ? '' : `OFFSET ${sql.value(query.offset)}`,
    ].join(' ');
    const rows = await this._query<{ k: string; v: DocumentValue }>(
      statement,
      sql,
      query.isConsistent === true,
    );
    return rows.map((r) => ({ key: r.k, value: r.v }));
  }

  protected async readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    // The groups that match, without the window; shared by the page and the total.
    const grouped = (sql: CouchbaseSql, select: string): string => {
      const having = (query.having ?? []).map((h) => {
        const value = query.values.find((v) => v.as === h.as);
        return value === undefined ? 'TRUE' : `(${sql.compare(sql.aggregate(value), h)})`;
      });
      return [
        `SELECT ${select} FROM ${this.keyspace} AS d WHERE ${sql.where(query.where ?? [])}`,
        query.groupBy.length > 0
          ? `GROUP BY ${query.groupBy.map((p) => sql.path(p)).join(', ')}`
          : '',
        having.length > 0 ? `HAVING ${having.join(' AND ')}` : '',
      ].join(' ');
    };
    const sql = new CouchbaseSql('d');
    const select = [
      ...query.groupBy.map((p, i) => `${sql.path(p)} AS g${String(i)}`),
      ...query.values.map((v, i) => `${sql.aggregate(v)} AS a${String(i)}`),
    ].join(', ');
    const order = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      const alias =
        at === -1 ? `a${String(query.values.findIndex((v) => v.as === o.by))}` : `g${String(at)}`;
      return `${alias} ${o.direction.toUpperCase()}`;
    });
    const statement = [
      grouped(sql, select),
      order.length > 0 ? `ORDER BY ${order.join(', ')}` : '',
      query.limit === undefined ? '' : `LIMIT ${sql.value(query.limit)}`,
      query.offset === undefined ? '' : `OFFSET ${sql.value(query.offset)}`,
    ].join(' ');
    const isConsistent = query.isConsistent === true;
    const rows = await this._query<Record<string, unknown>>(statement, sql, isConsistent);
    const countSql = new CouchbaseSql('d');
    const [total] = await this._query<number>(
      // Without GROUP BY a plain select gives a row per document; an aggregate gives one group.
      `SELECT RAW COUNT(*) FROM (${grouped(countSql, query.groupBy.length > 0 ? '1 AS x' : 'COUNT(*) AS x')}) AS t`,
      countSql,
      isConsistent,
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
      total: total ?? 0,
    };
  }

  protected async readCount(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
  ): Promise<number> {
    const sql = new CouchbaseSql('d');
    const statement = `SELECT RAW COUNT(*) FROM ${this.keyspace} AS d WHERE ${sql.where(where)}`;
    const [count] = await this._query<number>(statement, sql, isConsistent);
    return count ?? 0;
  }

  protected async writeIndex(index: DocumentIndex): Promise<void> {
    const sql = new CouchbaseSql(undefined, true);
    const fields = index.fields.map((f) => sql.path(f)).join(', ');
    const where =
      index.where === undefined || index.where.length === 0
        ? ''
        : ` WHERE ${sql.where(index.where)}`;
    await this._query(
      `CREATE INDEX \`${index.name}\` IF NOT EXISTS ON ${this.keyspace}(${fields})${where}`,
      sql,
      false,
    );
  }

  /**
   * The selected paths as an object: `{"o": {"k": d.\`o\`.\`k\`}}`. A missing path is left out of
   * it; an object left empty is removed by the base's projection.
   */
  private _selected(sql: CouchbaseSql, select: readonly string[]): string {
    const object = (tree: DocumentSelectTree, prefix: string): string =>
      `{${Object.entries(tree)
        .map(([key, node]) => {
          const path = `${prefix}${key}`;
          return `"${key}": ${node === true ? sql.path(path) : object(node, `${path}.`)}`;
        })
        .join(', ')}}`;
    return object(documentMatcher.selectTree(select), '');
  }

  private async _query<R>(
    statement: string,
    sql: CouchbaseSql,
    isConsistent: boolean,
  ): Promise<R[]> {
    try {
      const result = await this._store.native.query<R>(statement, {
        parameters: sql.parameters,
        ...(isConsistent ? { scanConsistency: couchbase.QueryScanConsistency.RequestPlus } : {}),
      });
      return result.rows;
    } catch (e) {
      throw mapError(e, { store: this._store.name, collection: this.name, op: 'query' });
    }
  }

  private async _call<T>(key: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw this._error(e, key);
    }
  }

  private _error(e: unknown, key: string): unknown {
    return e instanceof BaseError ? e : mapError(e, { key, collection: this.name });
  }

  private _cas(options: DocumentWriteOptions): { cas?: string } {
    return options.cas === undefined ? {} : { cas: options.cas };
  }
}

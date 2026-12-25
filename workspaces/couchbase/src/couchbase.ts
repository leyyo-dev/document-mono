import { BaseError, closing, connections, DeveloperError, transportPolicy } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  type DocumentSettings,
  DocumentBase,
  DocumentQuotaError,
  DocumentTimeoutError,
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
  type DocumentOpened,
} from '@leyyo/document';
import type {
  Bucket,
  Cluster,
  Collection,
  ConnectOptions,
  DurabilityLevel,
  Scope,
  TransactionAttemptContext,
  TransactionGetResult,
} from 'couchbase';
import {
  DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS,
  DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS,
  DocumentCouchbaseConfig,
  type DocumentCouchbaseOptions,
} from './config/couchbase.config.ts';
import { couchbaseSdk } from './couchbase-sdk.ts';
import { CouchbaseSql } from './sql.ts';

/** What `.native(...)` takes: the SDK's connect options and the durability of transactions. */
export type DocumentCouchbaseNative = ConnectOptions & {
  /**
   * Durability of transactions; `none` by default, which suits a single node. Use `majority` on
   * a cluster with replicas.
   */
  readonly durability?: DurabilityLevel;
};

/**
 * The setup of `DocumentCouchbase`: `.configure(...)`, `.native(...)` with the SDK's connect options and the durability of transactions, `.attach()`.
 */
export class DocumentCouchbaseSetup extends DocumentSetup<
  DocumentCouchbase,
  DocumentCouchbaseOptions,
  DocumentCouchbaseOptions,
  DocumentCouchbaseNative
> {}

interface Connected {
  readonly cluster: Cluster;
  readonly bucket: Bucket;
  readonly scope: Scope;
}

/** The SDK, `couchbase`. */
type CouchbaseModule = NonNullable<typeof couchbaseSdk.loaded>;

/** The errors of a cluster that cannot be reached; the only ones that mark an optional store down. */
const unavailableOf = (cb: CouchbaseModule): readonly (new (...args: never[]) => Error)[] => [
  cb.ServiceNotAvailableError,
  cb.RequestCanceledError,
];
/** A busy cluster: a rate limit, a quota, or a server that cannot take the request now (429). */
const quotaOf = (cb: CouchbaseModule): readonly (new (...args: never[]) => Error)[] => [
  cb.RateLimitedError,
  cb.QuotaLimitedError,
  cb.TemporaryFailureError,
];
/** At connect, a timeout or a busy server means the cluster cannot be reached. */
const unreachableOf = (cb: CouchbaseModule): readonly (new (...args: never[]) => Error)[] => [
  ...unavailableOf(cb),
  cb.TimeoutError,
  cb.TemporaryFailureError,
];

/** The longest a ping waits for the nodes. */
const PING_TIMEOUT_MS = 5000;
/** How often at most a timeout makes the store look whether the cluster still answers. */
const SUSPECT_EVERY_MS = 10_000;

// How often, and how far apart, a new collection is asked whether it takes requests.
const READY_TRIES = 40;
const READY_WAIT_MS = 250;
/** How often an index another pod builds is read before it counts as there: 60 s. */
const INDEX_READY_TRIES = 240;

/**
 * Turns an SDK error into the error of the document base; unknown ones stay as they are, and so
 * does every error while the SDK is not loaded (none of its errors exists then).
 */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  const couchbase = couchbaseSdk.loaded;
  if (couchbase === undefined) {
    return e;
  }
  if (e instanceof couchbase.DocumentNotFoundError) {
    return new DocumentMissingError(params);
  }
  if (e instanceof couchbase.DocumentExistsError) {
    return new DocumentExistsError(params);
  }
  if (e instanceof couchbase.CasMismatchError) {
    return new DocumentChangedError(params);
  }
  // A call that ran out of time (504); the ambiguous one may have written anyway.
  if (e instanceof couchbase.TimeoutError) {
    return DocumentTimeoutError.from(
      e,
      e instanceof couchbase.AmbiguousTimeoutError ? { ...params, isAmbiguous: true } : params,
    );
  }
  if (e instanceof couchbase.TransactionExpiredError) {
    return DocumentTimeoutError.from(e, params);
  }
  if (e instanceof couchbase.TransactionCommitAmbiguousError) {
    return DocumentTimeoutError.from(e, { ...params, isAmbiguous: true });
  }
  if (quotaOf(couchbase).some((cls) => e instanceof cls)) {
    return DocumentQuotaError.from(e, params);
  }
  if (unavailableOf(couchbase).some((cls) => e instanceof cls)) {
    return DocumentUnavailableError.from(e, params);
  }
  return e;
}

/**
 * A document store on Couchbase:
 * `DocumentCouchbase.create().configure(DOCUMENT_COUCHBASE_CONFIG).attach()` reads
 * `DOCUMENT_COUCHBASE_*`, `.configure({ url, bucket, ... })` takes the options. Collections must exist; they are
 * created by a command, like the indexes.
 */
export class DocumentCouchbase extends DocumentBase<Cluster, DocumentCouchbaseOptions> {
  private readonly _library: DocumentCouchbaseNative;
  private _connected: Connected | undefined;
  /** When a timeout last made the store look for the cluster. */
  private _suspectedAt: number | undefined;

  /** The setup of a Couchbase store. */
  static create(name?: string): DocumentCouchbaseSetup {
    return new DocumentCouchbaseSetup(
      name,
      (settings, n, library) => new DocumentCouchbase(n, settings, library),
      DocumentCouchbaseConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentCouchbaseOptions, DocumentCouchbaseOptions>,
    library: DocumentCouchbaseNative | undefined,
  ) {
    super('couchbase', name, settings, library);
    this._library = library ?? {};
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: DocumentCouchbaseOptions): DocumentCouchbaseOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes over `couchbases://` with the certificate verified (`tls_verify=none` leaves it
   * unverified), unless it has an exception (`insecure`). The first host off loopback is reported.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: DocumentCouchbaseOptions): void {
    const { url } = options;
    const isTls = /^couchbases:/i.test(url);
    const isUnverified = /[?&]tls_verify=none(&|#|$)/i.test(url);
    const hosts = this._hostsOf(url).filter((h) => h !== '');
    if (hosts.length === 0) {
      // No host: the library refuses the connection string when the store opens.
      return;
    }
    transportPolicy.check({
      kind: 'couchbase',
      name: this.name,
      address: hosts.find((h) => !transportPolicy.isLoopback(h)) ?? hosts[0] ?? url,
      tls: !isTls ? 'none' : isUnverified ? 'unverified' : 'verified',
      hasCredentials: options.password !== undefined,
      insecure: options.insecure,
      setting:
        'DOCUMENT_COUCHBASE_URL (couchbases://; a private CA: .native({ security: { trustStorePath } })), or DOCUMENT_COUCHBASE_INSECURE_REASON',
    });
  }
  /** The hosts of a connection string (`scheme://[user@]h1[:p],h2[:p]/...`), without credentials. */
  private _hostsOf(url: string): string[] {
    const authority = url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0] ?? '';
    const at = authority.lastIndexOf('@');
    return (at < 0 ? authority : authority.slice(at + 1))
      .split(',')
      .map((h) => decodeURIComponent(h));
  }

  /**
   * The SDK's cluster.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get native(): Cluster {
    return this.connected.cluster;
  }

  /**
   * The cluster, bucket and scope.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get connected(): Connected {
    if (this._connected === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The Couchbase cluster of the store "${this.name}" exists once the store is connected`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A store opens at bootstrap when it is eager, else on its first call; before that, and after close, native has nothing to give.',
          fix: `Await connect() of the "${this.name}" store before reading native, read it after a call, check isConnected first, or open it at start with .configure({ ..., eager: true }) (DOCUMENT_EAGER=true).`,
        },
      );
    }
    return this._connected;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._connected !== undefined;
  }

  /** What the store answers itself; the rest runs on the scan path of the base. */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: true, hasDateType: false };
  }

  /**
   * Connects to the cluster of the options and opens their bucket and scope.
   * @throws {ConfigLoadError} when the config of the store is missing or wrong.
   * @throws {DocumentUnavailableError} when the cluster cannot be reached.
   * @throws {DeveloperError} `leyyo.document.couchbase.bad-settings` when the connection string,
   * an option or the credentials are wrong.
   */
  protected async open(): Promise<DocumentOpened | undefined> {
    if (this._connected !== undefined) {
      return undefined;
    }
    const { url, bucket, scope, username, password, kvTimeoutMs, queryTimeoutMs } = this.resolved();
    // Durability is for transactions; the rest goes to the SDK's connect.
    const connect: ConnectOptions = { ...this._library };
    delete (connect as { durability?: unknown }).durability;
    // The options win over `.native(...)`; without either, the ceilings of dsr.10.3. `0` keeps
    // the SDK's own default.
    const kvTimeout =
      kvTimeoutMs ?? connect.timeouts?.kvTimeout ?? DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS;
    const queryTimeout =
      queryTimeoutMs ??
      connect.timeouts?.queryTimeout ??
      DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS;
    connect.timeouts = {
      ...connect.timeouts,
      ...(kvTimeout > 0 ? { kvTimeout } : {}),
      ...(queryTimeout > 0 ? { queryTimeout } : {}),
    };
    // Loaded on the first open: importing the driver loads no SDK.
    const couchbase = await couchbaseSdk.load();
    let cluster: Cluster | undefined;
    try {
      const connected = await couchbase.connect(url, {
        ...connect,
        username,
        ...(password === undefined ? {} : { password }),
      });
      cluster = connected;
      const opened = connected.bucket(bucket);
      const inner = opened.scope(scope ?? '_default');
      return {
        keep: () => {
          this._connected = { cluster: connected, bucket: opened, scope: inner };
        },
        close: () => connected.close(),
      };
    } catch (e) {
      await closing.quietly(() => cluster?.close(), {
        area: 'document',
        tech: 'couchbase',
        what: 'cluster of a failed connect',
      });
      if (unreachableOf(couchbase).some((cls) => e instanceof cls)) {
        throw DocumentUnavailableError.from(e, {
          connection: this.name,
          driver: this.tech,
          op: 'connect',
        });
      }
      // A wrong connection string, option or credential: trying again never helps.
      throw DeveloperError.from(
        e,
        `The Couchbase store "${this.name}" cannot connect with its settings`,
        {
          $code: 'leyyo.document.couchbase.bad-settings',
          connection: this.name,
          driver: this.tech,
          hint: 'The server refused the settings, or the SDK could not read them (the connection string, an option, the credentials); only an unreachable server is retried.',
          fix: 'Correct the url, username, password or the options of .native(...) of this store (DOCUMENT_COUCHBASE_* for the config); the cause says which.',
        },
      );
    }
  }

  /** Closes the connection. */
  protected async shut(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    await connected?.cluster.close();
  }

  /**
   * The error of the document base for an error of the library, as the calls of the store map it;
   * one it does not know stays as it is. Only `DocumentUnavailableError` marks an optional store
   * down.
   */
  mapError(e: unknown, op: string): unknown {
    return mapError(e, { connection: this.name, driver: this.tech, op });
  }

  /** The collection of this name. */
  collection(name: string): CouchbaseCollection {
    return new CouchbaseCollection(this, name);
  }

  /**
   * Asks the nodes for the key-value and the query service, at most 5 s. The SDK's ping never
   * fails for a node that does not answer: its report says so, node by node. A service none of
   * whose nodes answers fails the ping; one node of several does not.
   */
  protected async sendPing(): Promise<void> {
    const silent = (await this._reached()).filter((s) => !s.isAnswering).map((s) => s.service);
    if (silent.length > 0) {
      throw this._silent(silent);
    }
  }

  /**
   * After a call that ran out of time: looks in the background whether the cluster still answers,
   * once at a time and at most every 10 seconds. The SDK reports a cluster that went away as a
   * timeout, which alone never takes a store down; when no node of any service answers, the
   * connection is reported down.
   */
  suspect(): void {
    if (this._suspectedAt !== undefined && Date.now() - this._suspectedAt < SUSPECT_EVERY_MS) {
      return;
    }
    this._suspectedAt = Date.now();
    void this._reached()
      .then((services) => {
        if (services.length > 0 && services.every((s) => !s.isAnswering)) {
          connections
            .find('document', this.name)
            ?.report(this._silent(services.map((s) => s.service)));
        }
      })
      // The ping itself failed (the store closed meanwhile): the next call says why.
      .catch(() => undefined);
  }

  /** The services of the cluster, and whether a node of each answers. */
  private async _reached(): Promise<{ service: string; isAnswering: boolean }[]> {
    const { ServiceType, PingState } = couchbaseSdk.get();
    try {
      const report = await this.connected.bucket.ping({
        serviceTypes: [ServiceType.KeyValue, ServiceType.Query],
        timeout: PING_TIMEOUT_MS,
      });
      return Object.entries(report.services)
        .filter(([, nodes]) => nodes.length > 0)
        .map(([service, nodes]) => ({
          service,
          isAnswering: nodes.some((n) => n.state === PingState.Ok),
        }));
    } catch (e) {
      throw mapError(e, { connection: this.name, driver: this.tech, op: 'ping' });
    }
  }

  private _silent(services: readonly string[]): DocumentUnavailableError {
    return new DocumentUnavailableError({
      connection: this.name,
      driver: this.tech,
      op: 'ping',
      services,
    });
  }

  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    let result: T | undefined;
    try {
      await this.native.transactions().run(
        async (ctx) => {
          result = await work(new CouchbaseTransaction(ctx));
        },
        { durabilityLevel: this._library.durability ?? couchbaseSdk.get().DurabilityLevel.None },
      );
    } catch (e) {
      const cause = (e as { cause?: unknown }).cause;
      throw cause instanceof BaseError
        ? cause
        : mapError(e, { connection: this.name, driver: this.tech, op: 'transaction' });
    }
    return result as T;
  }
}

/** How the SDK's transactions name a document that changed since it was read. */
const CAS_LOST = /\bcas_mismatch\b/;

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
      if (e instanceof couchbaseSdk.get().DocumentNotFoundError) {
        return undefined;
      }
      throw mapError(e, this._params(collection, key));
    }
    // The CAS of the document, as a read outside gives it, so a caller can compare revisions.
    const record: DocumentRecord = {
      key,
      value: found.content as DocumentValue,
      cas: found.cas.toString(),
    };
    this._reads.set(record, found);
    return record;
  }

  async insert(collection: DocumentCollection, key: string, value: DocumentValue): Promise<void> {
    try {
      await this._ctx.insert(this._native(collection), key, value);
    } catch (e) {
      throw mapError(e, this._params(collection, key));
    }
  }

  async replace(
    collection: DocumentCollection,
    record: DocumentRecord,
    value: DocumentValue,
  ): Promise<void> {
    const found = this._read(collection, record);
    try {
      await this._ctx.replace(found, value);
    } catch (e) {
      throw this._lostOr(e, collection, record.key);
    }
  }

  async remove(collection: DocumentCollection, record: DocumentRecord): Promise<void> {
    const found = this._read(collection, record);
    try {
      await this._ctx.remove(found);
    } catch (e) {
      throw this._lostOr(e, collection, record.key);
    }
  }

  /** What every error of a call carries. */
  private _params(collection: DocumentCollection, key: string): Record<string, unknown> {
    const { name, tech } = collection.store;
    return { connection: name, driver: tech, collection: collection.name, op: 'transaction', key };
  }

  private _native(collection: DocumentCollection): Collection {
    return (collection as CouchbaseCollection).native;
  }

  /**
   * The error of a write whose document another write changed since this transaction read it. The
   * SDK (4.8.0) ends the transaction then instead of running the work again, and names the reason
   * only in the text of the cause: `unable to create staged replace ec="cas_mismatch (9)"`.
   */
  private _lostOr(e: unknown, collection: DocumentCollection, key: string): unknown {
    const params = this._params(collection, key);
    const cause = (e as { cause?: unknown }).cause;
    return e instanceof couchbaseSdk.get().TransactionOperationFailedError &&
      cause instanceof Error &&
      CAS_LOST.test(cause.message)
      ? DocumentChangedError.from(e, params)
      : mapError(e, params);
  }

  private _read(collection: DocumentCollection, record: DocumentRecord): TransactionGetResult {
    const found = this._reads.get(record);
    if (found === undefined) {
      throw new DeveloperError(
        'leyyo.document.couchbase.not-read',
        `A transaction replaces or removes a record of the collection "${collection.name}" it did not read`,
        {
          key: record.key,
          collection: collection.name,
          hint: 'A transaction replaces or removes only what it read itself, under the version it read; a record read outside it has none.',
          fix: 'Read the record with tx.get(collection, key) inside the work and pass that record to tx.replace(...) or tx.remove(...).',
        },
      );
    }
    return found;
  }
}

/** A collection of `DocumentCouchbase`. */
export class CouchbaseCollection extends DocumentCollection<Collection> {
  private readonly _store: DocumentCouchbase;

  /** Takes the store and the name. */
  constructor(store: DocumentCouchbase, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The collection of the library. */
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
      if (!(e instanceof couchbaseSdk.get().CollectionExistsError)) {
        throw mapError(e, {
          connection: this._store.name,
          driver: this._store.tech,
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
            connection: this._store.name,
            driver: this._store.tech,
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
      if (e instanceof couchbaseSdk.get().DocumentNotFoundError) {
        return undefined;
      }
      throw this._error(e, 'get', key);
    }
  }

  /** The keys one by one, at most `DOCUMENT_READ_CONCURRENCY` at once. */
  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return this.readEach(keys, (k) => this.readOne(k));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return this._call('exists', key, async () => (await this.native.exists(key)).exists);
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._call('insert', key, async () =>
      (await this.native.insert(key, value)).cas.toString(),
    );
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._call('replace', key, async () =>
      (await this.native.replace(key, value, this._cas(options))).cas.toString(),
    );
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._call('upsert', key, async () =>
      (await this.native.upsert(key, value)).cas.toString(),
    );
  }

  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    const unset = patch.unset ?? [];
    return this._call('patch', key, async () => {
      // A removed path that is missing fails the whole sub-document call, so only the existing
      // ones are removed, under the CAS of the lookup.
      const looked = await this.native.lookupIn(key, [
        couchbaseSdk.get().LookupInSpec.get(couchbaseSdk.get().LookupInMacro.Cas),
        ...unset.map((p) => couchbaseSdk.get().LookupInSpec.exists(p)),
      ]);
      const specs = [
        ...Object.entries(patch.set ?? {}).map(([p, v]) =>
          couchbaseSdk.get().MutateInSpec.upsert(p, v, { createPath: true }),
        ),
        ...unset
          .filter((_p, i) => looked.content[i + 1]?.value === true)
          .map((p) => couchbaseSdk.get().MutateInSpec.remove(p)),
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
    await this._call('remove', key, () => this.native.remove(key, this._cas(options)));
  }

  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    return this._call(
      'increment',
      key,
      async () => (await this.native.binary().increment(key, delta, { initial })).value,
    );
  }

  /** SQL++ compares every value in the order it sorts by: every place is read in the statement. */
  protected override canSeek(): boolean {
    return true;
  }

  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    const sql = new CouchbaseSql('d');
    // The key breaks ties, so pages of one order never overlap or skip a document; in the
    // direction of the last term, so one index gives it: the paths and the id in that direction.
    const order = [
      ...(query.orderBy ?? []).map((o) => `${sql.path(o.path)} ${o.direction.toUpperCase()}`),
      `META(d).id ${documentMatcher.keyDirection(query.orderBy ?? []).toUpperCase()}`,
    ];
    const statement = [
      // The CAS as a string: a number of JSON loses the low digits of the 64-bit value.
      `SELECT META(d).id AS k, TOSTRING(META(d).cas) AS c, ${query.select === undefined ? 'd' : this._selected(sql, query.select)} AS v FROM ${this.keyspace} AS d WHERE ${sql.where(query.where ?? [])}`,
      // A keyset page: strictly after the place, in the order written below.
      query.after === undefined ? '' : `AND (${sql.after(query.orderBy ?? [], query.after)})`,
      `ORDER BY ${order.join(', ')}`,
      query.limit === undefined ? '' : `LIMIT ${sql.value(query.limit)}`,
      query.offset === undefined ? '' : `OFFSET ${sql.value(query.offset)}`,
    ].join(' ');
    const rows = await this._query<{ k: string; c: string; v: DocumentValue }>(
      statement,
      sql,
      query.isConsistent === true,
    );
    return rows.map((r) => ({ key: r.k, value: r.v, cas: r.c }));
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
    const ordered = new Set<string>();
    const order = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      const alias =
        at === -1 ? `a${String(query.values.findIndex((v) => v.as === o.by))}` : `g${String(at)}`;
      ordered.add(alias);
      return `${alias} ${o.direction.toUpperCase()}`;
    });
    // The group keys name a group, so they end an order or a window: SQL++ gives rows that are
    // equal in the ORDER BY in any order, and pages of groups would skip or repeat one.
    if (documentMatcher.hasGroupOrder(query)) {
      order.push(
        ...query.groupBy.flatMap((_p, i) =>
          ordered.has(`g${String(i)}`) ? [] : [`g${String(i)} ASC`],
        ),
      );
    }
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

  /**
   * `CREATE INDEX ... IF NOT EXISTS`, ended with `META().id` where it can be (`canEndWithKey`), so
   * an ordered page is read from the index. The statement keeps an index of this name whatever its
   * keys are, so an older one without the id is looked up and warned about.
   */
  protected async writeIndex(index: DocumentIndex): Promise<void> {
    const sql = new CouchbaseSql(undefined, true);
    const endsWithKey = this.canEndWithKey(index);
    try {
      await this._query(sql.createIndex(this.keyspace, index, endsWithKey), sql, false);
    } catch (e) {
      // Pods that start together race for the same indexes: while one builds an index of the
      // keyspace, GSI refuses another build ("Build Already In Progress") and finishes it in the
      // background. An index that is there counts as made once it is online.
      if (!(await this._awaitIndex(index.name))) {
        throw e;
      }
    }
    if (endsWithKey && (await this._isWithoutKey(index))) {
      this.warnIndexWithoutKey(index, 'META().id');
    }
  }

  /**
   * Whether the index of this name has the declared fields alone, without the id. One of other
   * fields is not told apart here: `IF NOT EXISTS` keeps it as it always did. `false` as well when
   * the user may not read the catalog; the index itself is there by now.
   */
  private async _isWithoutKey(index: DocumentIndex): Promise<boolean> {
    const sql = new CouchbaseSql(undefined);
    const statement = `SELECT RAW index_key FROM system:indexes WHERE ${this._indexNamed(sql, index.name)}`;
    const [keys] = await this._query<string[]>(statement, sql, false).catch(() => []);
    // The catalog writes a path as (`o`.`g`), a descending one with DESC behind it.
    const paths = (keys ?? []).map((k) => k.replace(/ DESC$/, '').replace(/[`()\s]/g, ''));
    return paths.join('\n') === index.fields.join('\n');
  }

  /** The condition of an index of this collection in `system:indexes`. */
  private _indexNamed(sql: CouchbaseSql, name: string): string {
    const { bucket, scope } = this._store.connected;
    return (
      `bucket_id = ${sql.value(bucket.name)} AND scope_id = ${sql.value(scope.name)} ` +
      `AND keyspace_id = ${sql.value(this.name)} AND name = ${sql.value(name)}`
    );
  }

  /**
   * Waits until the index is online; `false` when it does not exist. One that stays in its build
   * past the wait is given back as there: the server goes on building it.
   */
  private async _awaitIndex(name: string): Promise<boolean> {
    const sql = new CouchbaseSql(undefined);
    const statement = `SELECT RAW state FROM system:indexes WHERE ${this._indexNamed(sql, name)}`;
    for (let attempt = 1; ; attempt++) {
      const [state] = await this._query<string>(statement, sql, false);
      if (state === undefined) {
        return false;
      }
      if (state === 'online' || attempt >= INDEX_READY_TRIES) {
        return true;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, READY_WAIT_MS);
      });
    }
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
        ...(isConsistent
          ? { scanConsistency: couchbaseSdk.get().QueryScanConsistency.RequestPlus }
          : {}),
      });
      return result.rows;
    } catch (e) {
      throw this._seen(mapError(e, this._params('query')));
    }
  }

  /** What every error of a call carries. */
  private _params(op: string, key?: string): Record<string, unknown> {
    return {
      connection: this._store.name,
      driver: this._store.tech,
      collection: this.name,
      op,
      ...(key === undefined ? {} : { key }),
    };
  }

  private async _call<T>(op: string, key: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw this._error(e, op, key);
    }
  }

  private _error(e: unknown, op: string, key: string): unknown {
    return e instanceof BaseError ? e : this._seen(mapError(e, this._params(op, key)));
  }

  /** The error, after a timeout made the store look whether the cluster is still there. */
  private _seen(e: unknown): unknown {
    if (e instanceof DocumentTimeoutError) {
      this._store.suspect();
    }
    return e;
  }

  private _cas(options: DocumentWriteOptions): { cas?: string } {
    return options.cas === undefined ? {} : { cas: options.cas };
  }
}

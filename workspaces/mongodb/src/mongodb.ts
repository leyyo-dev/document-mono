import {
  BaseError,
  callDeadline,
  closing,
  DeveloperError,
  networkErrors,
  transportPolicy,
} from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentConflictError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
  DocumentRegexLimitError,
  DocumentSetup,
  type DocumentSettings,
  DocumentBase,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documentMatcher,
  queryCheck,
  type DocumentCapabilities,
  type DocumentGroup,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentHaving,
  type DocumentIndex,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
  type DocumentOpened,
} from '@leyyo/document';
import type {
  ClientSession,
  Collection,
  Db,
  Document,
  Filter,
  MongoClient,
  MongoClientOptions,
} from 'mongodb';
import {
  DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_SERVER_SELECTION_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_WRITE_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS,
  DocumentMongodbConfig,
  type DocumentMongodbOptions,
} from './config/mongodb.config.ts';
import { MongoFilter } from './filter.ts';
import { withinLimit } from './time-limit.ts';
import { mongodbSdk } from './mongodb-sdk.ts';

/**
 * The setup of `DocumentMongodb`: `.configure(...)`, `.native(...)` with the driver's client
 * options (`auth`, TLS, pool sizes, ...), `.attach()`.
 */
export class DocumentMongodbSetup extends DocumentSetup<
  DocumentMongodb,
  DocumentMongodbOptions,
  DocumentMongodbOptions,
  MongoClientOptions
> {}

/** A document as MongoDB keeps it: the key in `_id`, the CAS in `_cas`, then the body. */
export interface MongoDocument extends Document {
  _id: string;
  _cas?: string;
}

interface Connected {
  readonly client: MongoClient;
  readonly db: Db;
  /** The `maxTimeMS` of every query, from `queryTimeoutMs`; none when it is off. */
  readonly maxTimeMs?: number | undefined;
  /** The limit of a write of a document, from `writeTimeoutMs`; none when it is off. */
  readonly writeMs?: number | undefined;
}

// The key of a document and the CAS that changes on every write; a body never holds them.
const RESERVED = ['_id', '_cas'];
const DUPLICATE_KEY = 11000;
const BROKEN_INDEX = 'The {{collection}} documents already break the unique index {{index}}';
// The collection exists already.
const NAMESPACE_EXISTS = 48;
// An index of the same keys has another name (IndexOptionsConflict), or one of the same name has
// other keys or options (IndexKeySpecsConflict).
const INDEX_CONFLICTS: readonly unknown[] = [85, 86];
// The most fields MongoDB takes in one index ("too many compound keys" above it).
const MAX_INDEX_KEYS = 32;
// The server stopped an operation that ran out of its `maxTimeMS` (MaxTimeMSExpired).
const MAX_TIME_EXPIRED = 50;
// `$regexMatch` stopped by PCRE (`Error occurred while executing the regular expression in
// $regexMatch. Result code: match limit exceeded`): a regular expression of the linear subset
// against a very long text, about 10 000 000 steps for one document.
const REGEX_EXECUTION_FAILED = 51156;
// Another transaction wrote the same document first (WriteConflict).
const WRITE_CONFLICT = 112;
// The driver's mark of an error after which the whole transaction may run again.
const TRANSIENT_TRANSACTION = 'TransientTransactionError';
// The driver's mark of a commit without an answer: the transaction may have happened.
const UNKNOWN_COMMIT = 'UnknownTransactionCommitResult';
// A socket limit above this leaves the server 500 ms less for a query, so the server ends it before
// the socket gives up (the Couchbase SDK does the same with the timeout of a query).
const QUERY_MARGIN_ABOVE_MS = 5000;
const QUERY_MARGIN_MS = 500;
// The name of the driver's error for a caller that waited too long for a pooled connection; the
// driver does not export its class.
const WAIT_QUEUE_TIMEOUT = 'MongoWaitQueueTimeoutError';

/** The MongoDB driver, `mongodb`. */
type MongodbModule = NonNullable<typeof mongodbSdk.loaded>;

/** The errors of a server that cannot be reached; the only ones that mark an optional store down. */
const unavailableOf = (m: MongodbModule): readonly (new (...args: never[]) => Error)[] => [
  m.MongoNetworkError,
  m.MongoServerSelectionError,
  m.MongoNotConnectedError,
  m.MongoServerClosedError,
  m.MongoClientClosedError,
];
/**
 * Whether the error carries a network code of core, a failed DNS lookup of a `mongodb+srv` URL
 * (`ETIMEOUT`, `ESERVFAIL`) included: one that may work when tried again later.
 */
function isUnreachable(e: unknown): boolean {
  return networkErrors.isNetwork(e);
}

/**
 * Turns a driver error into the error of the document base; unknown ones stay as they are, and so
 * does every error while the driver is not loaded (none of its errors exists then).
 */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  const m = mongodbSdk.loaded;
  if (e instanceof BaseError || m === undefined) {
    return e;
  }
  const { MongoNetworkTimeoutError, MongoOperationTimeoutError, MongoServerError } = m;
  if (e instanceof MongoServerError && e.code === DUPLICATE_KEY) {
    // A unique index other than the key's names itself in the message, its fields in
    // `keyPattern` (never the values of `keyValue`, which may be personal data).
    const index = /index: (\S+) dup key/.exec(e.message)?.[1];
    if (index === undefined || index === '_id_') {
      return new DocumentExistsError(params);
    }
    const pattern: unknown = e['keyPattern'];
    const fields =
      typeof pattern === 'object' && pattern !== null ? Object.keys(pattern) : ([] as string[]);
    const broken = { ...params, index, ...(fields.length === 0 ? {} : { fields }) };
    // Without a key it is the index itself that cannot be made: documents of it break it already.
    return params['key'] === undefined
      ? new DocumentExistsError(BROKEN_INDEX, { ...broken, $variant: 'index' })
      : new DocumentExistsError(broken);
  }
  // The timeout of one operation (`timeoutMS`), of a socket that stopped answering
  // (`socketTimeoutMS`) or of the wait for a pooled connection (`waitQueueTimeoutMS`): a busy or
  // slow moment, never a reason to mark the store down (dsr.10.2) (504). At connect the driver's
  // own path maps a timeout to unavailable.
  // A query the server stopped at its `maxTimeMS` (`queryTimeoutMs`) is a timeout too.
  if (
    e instanceof MongoOperationTimeoutError ||
    e instanceof MongoNetworkTimeoutError ||
    (e instanceof MongoServerError && e.code === MAX_TIME_EXPIRED) ||
    (e instanceof Error && e.name === WAIT_QUEUE_TIMEOUT)
  ) {
    return DocumentTimeoutError.from(e, params);
  }
  // The engine's own limit on a caller's expression: the query, not the store, is at fault (422).
  if (e instanceof MongoServerError && e.code === REGEX_EXECUTION_FAILED) {
    return DocumentRegexLimitError.from(e, params);
  }
  // Seen once the driver gave up running the transaction again.
  if (e instanceof MongoServerError && e.code === WRITE_CONFLICT) {
    return DocumentConflictError.from(e, params);
  }
  if (unavailableOf(m).some((cls) => e instanceof cls)) {
    return DocumentUnavailableError.from(e, params);
  }
  return e;
}

/**
 * The error of a write: one that ran out of time may have happened (`isAmbiguous`), unless it never
 * got a connection of the pool.
 */
function ambiguousOf(e: unknown, params: Record<string, unknown>): unknown {
  const mapped = mapError(e, params);
  if (!(mapped instanceof DocumentTimeoutError)) {
    return mapped;
  }
  if (e instanceof Error && e.name === WAIT_QUEUE_TIMEOUT) {
    return mapped;
  }
  const given = { ...mapped.params, isAmbiguous: true };
  const [cause] = mapped.$causes;
  return cause === undefined
    ? new DocumentTimeoutError(given)
    : DocumentTimeoutError.from(cause, given);
}

/**
 * The limits a connection string sets, by the driver's name of the option, whatever its case. One
 * that is no number is left to the driver, which refuses the URL.
 */
function limitsOf(url: string): (name: string) => number | undefined {
  const query = new URLSearchParams(url.split('?')[1]);
  const given = new Map([...query].map(([name, value]) => [name.toLowerCase(), value]));
  return (name) => {
    const value = given.get(name.toLowerCase());
    return value === undefined || !/^\d+$/.test(value) ? undefined : Number(value);
  };
}

/**
 * The `maxTimeMS` of the queries: `queryTimeoutMs` when given, else the socket limit less a margin,
 * so the server stops a query no later than the client gives up on it; none when it is `0`.
 */
function maxTimeOf(
  queryTimeoutMs: number | undefined,
  socketTimeoutMs: number,
): number | undefined {
  const limit =
    queryTimeoutMs ??
    (socketTimeoutMs > QUERY_MARGIN_ABOVE_MS ? socketTimeoutMs - QUERY_MARGIN_MS : socketTimeoutMs);
  return limit > 0 ? limit : undefined;
}

/** A new CAS. */
function newCas(): string {
  return new (mongodbSdk.get().ObjectId)().toHexString();
}

/**
 * Refuses a body or paths that name the reserved fields.
 * @throws {DeveloperError} `leyyo.document.mongodb.reserved-field`.
 */
function checkFields(fields: readonly string[], collection: string): void {
  const reserved = fields.filter((f) => RESERVED.includes(f.split('.')[0] ?? ''));
  if (reserved.length > 0) {
    throw new DeveloperError(
      'leyyo.document.mongodb.reserved-field',
      `A document of the MongoDB collection "${collection}" writes _id or _cas`,
      {
        collection,
        fields: reserved,
        hint: 'The MongoDB store keeps the key in _id and the CAS in _cas; a body or path naming them would overwrite them.',
        fix: 'Rename the fields of the body (e.g. id or refId instead of _id); the key is the first argument of insert, replace and upsert.',
      },
    );
  }
}

/** A stored document as a record: `_id` is the key, `_cas` the CAS, the rest the body. */
function toRecord(found: MongoDocument): DocumentRecord {
  const { _id: id, _cas: cas, ...value } = found;
  return { key: id, value, ...(typeof cas === 'string' ? { cas } : {}) };
}

/** The filter of a key, and of its CAS when one is given. */
function byKey(key: string, cas?: string): Filter<MongoDocument> {
  return cas === undefined ? { _id: key } : { _id: key, _cas: cas };
}

/**
 * A document store on MongoDB: `DocumentMongodb.create().configure(DOCUMENT_MONGODB_CONFIG).attach()`
 * reads `DOCUMENT_MONGODB_*`, `.configure({ url, database })` takes the options. A document is stored with its key in `_id` (a
 * string) and its CAS in `_cas`; collections are created by MongoDB on the first write, indexes
 * by a command.
 */
export class DocumentMongodb extends DocumentBase<MongoClient, DocumentMongodbOptions> {
  private readonly _library: MongoClientOptions;
  private _connected: Connected | undefined;

  /** The setup of a MongoDB store. */
  static create(name?: string): DocumentMongodbSetup {
    return new DocumentMongodbSetup(
      name,
      (settings, n, library) => new DocumentMongodb(n, settings, library),
      DocumentMongodbConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMongodbOptions, DocumentMongodbOptions>,
    library: MongoClientOptions | undefined,
  ) {
    super('mongodb', name, settings, library);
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
  protected override toOptions(values: DocumentMongodbOptions): DocumentMongodbOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback it
   * goes with TLS and the certificate verified, unless it has an exception (`insecure`). The URL is
   * read as it is: `mongodb+srv://` and `tls=true` (or `tls` of `.native(...)`) turn TLS on,
   * `tlsAllowInvalidCertificates`, `tlsAllowInvalidHostnames` and `tlsInsecure` leave it
   * unverified. The first host off loopback is reported.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: DocumentMongodbOptions): void {
    const { url } = options;
    const query = new Map(
      [...new URLSearchParams(url.split('?')[1]?.split('#')[0] ?? '')].map(([k, v]) => [
        k.toLowerCase(),
        v.toLowerCase(),
      ]),
    );
    const flag = (key: string, own: boolean | undefined): boolean | undefined =>
      own ?? (query.has(key.toLowerCase()) ? query.get(key.toLowerCase()) === 'true' : undefined);
    const own = this._library;
    const isTls = flag('tls', own.tls) ?? flag('ssl', own.ssl) ?? /^mongodb\+srv:/i.test(url);
    const isUnverified = [
      flag('tlsAllowInvalidCertificates', own.tlsAllowInvalidCertificates),
      flag('tlsAllowInvalidHostnames', own.tlsAllowInvalidHostnames),
      flag('tlsInsecure', own.tlsInsecure),
    ].includes(true);
    const hosts = this._hostsOf(url).filter((h) => h !== '');
    if (hosts.length === 0) {
      // No host: the library refuses the connection string when the store opens.
      return;
    }
    transportPolicy.check({
      kind: 'mongodb',
      name: this.name,
      address: hosts.find((h) => !transportPolicy.isLoopback(h)) ?? hosts[0] ?? url,
      tls: !isTls ? 'none' : isUnverified ? 'unverified' : 'verified',
      hasCredentials:
        /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url) ||
        options.username !== undefined ||
        own.auth !== undefined,
      insecure: options.insecure,
      setting:
        'DOCUMENT_MONGODB_URL (mongodb+srv:// or tls=true; a private CA: .native({ tlsCAFile })), or DOCUMENT_MONGODB_INSECURE_REASON',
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
   * The driver's client.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get native(): MongoClient {
    return this.connected.client;
  }

  /**
   * The client and the database.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get connected(): Connected {
    if (this._connected === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The MongoDB client of the store "${this.name}" exists once the store is connected`,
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

  /**
   * Transactions need a replica set or a sharded cluster; a standalone server refuses them.
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: true, hasTransactions: true, hasDateType: false };
  }

  /**
   * Connects the client and opens the database of the options.
   * @throws {ConfigLoadError} when the config of the store is missing or wrong.
   * @throws {DocumentUnavailableError} when the server cannot be reached, or the DNS lookup of a
   * `mongodb+srv` URL fails.
   * @throws {DeveloperError} `leyyo.document.mongodb.bad-settings` when the URL, the database name, an
   * option or the credentials are wrong.
   */
  protected async open(): Promise<DocumentOpened | undefined> {
    if (this._connected !== undefined) {
      return undefined;
    }
    const options = this.resolved();
    const { url, database, username, password, socketTimeoutMs, acquireTimeoutMs, queryTimeoutMs } =
      options;
    const client = this._library;
    // The options win over `.native(...)`, which wins over the URL; without any, the ceilings of
    // dsr.10.3. `0` is the driver's own "no limit".
    const inUrl = limitsOf(url);
    const limits = {
      socketTimeoutMS:
        socketTimeoutMs ??
        client.socketTimeoutMS ??
        inUrl('socketTimeoutMS') ??
        DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS,
      waitQueueTimeoutMS:
        acquireTimeoutMs ??
        client.waitQueueTimeoutMS ??
        inUrl('waitQueueTimeoutMS') ??
        DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS,
      connectTimeoutMS:
        options.connectTimeoutMs ??
        client.connectTimeoutMS ??
        inUrl('connectTimeoutMS') ??
        DOCUMENT_MONGODB_DEFAULT_CONNECT_TIMEOUT_MS,
      serverSelectionTimeoutMS:
        options.serverSelectionTimeoutMs ??
        client.serverSelectionTimeoutMS ??
        inUrl('serverSelectionTimeoutMS') ??
        DOCUMENT_MONGODB_DEFAULT_SERVER_SELECTION_TIMEOUT_MS,
    };
    const writeMs = options.writeTimeoutMs ?? DOCUMENT_MONGODB_DEFAULT_WRITE_TIMEOUT_MS;
    const auth =
      client.auth === undefined && username !== undefined
        ? { auth: { username, ...(password === undefined ? {} : { password }) } }
        : {};
    // Loaded on the first open: importing the store loads no driver.
    const m = await mongodbSdk.load();
    let opened: MongoClient | undefined;
    let db: Db;
    try {
      // The constructor parses the URL; a wrong one throws here, as does a wrong database name.
      opened = new m.MongoClient(url, { ...client, ...auth, ...limits });
      db = opened.db(database);
      await opened.connect();
    } catch (e) {
      await closing.quietly(() => opened?.close(), {
        area: 'document',
        tech: 'mongodb',
        what: 'client of a failed connect',
      });
      // At connect a timeout means the server cannot be reached; so does a failed DNS lookup.
      if (
        unavailableOf(m).some((cls) => e instanceof cls) ||
        e instanceof m.MongoOperationTimeoutError ||
        isUnreachable(e)
      ) {
        throw DocumentUnavailableError.from(e, {
          connection: this.name,
          driver: this.tech,
          op: 'connect',
        });
      }
      // A wrong URL, option or credential: trying again never helps.
      throw DeveloperError.from(
        e,
        `The MongoDB store "${this.name}" cannot connect with its settings`,
        {
          $code: 'leyyo.document.mongodb.bad-settings',
          connection: this.name,
          driver: this.tech,
          hint: 'The server refused the settings, or the driver could not read them (the URL, the database name, an option, the credentials); only an unreachable server is retried.',
          fix: 'Correct the url, database, username, password or the options of .native(...) of this store (DOCUMENT_MONGODB_* for the config); the cause says which.',
        },
      );
    }
    return {
      keep: () => {
        this._connected = {
          client: opened,
          db,
          maxTimeMs: maxTimeOf(queryTimeoutMs, limits.socketTimeoutMS),
          writeMs: writeMs > 0 ? writeMs : undefined,
        };
      },
      close: () => opened.close(),
    };
  }

  /**
   * Runs a call on a document or a query within the limit of the whole call: `writeTimeoutMs` for
   * a write; for a read the server's limit (`maxTimeMS`) and a margin, so the server answers first.
   */
  limited<T>(
    isWrite: boolean,
    params: Record<string, unknown>,
    work: () => Promise<T>,
  ): Promise<T> {
    const { maxTimeMs, writeMs } = this.connected;
    const readMs = maxTimeMs === undefined ? undefined : maxTimeMs + QUERY_MARGIN_MS;
    return withinLimit(isWrite ? writeMs : readMs, () => params, work);
  }

  /** The server's limit of a write, `{ maxTimeMS }` from `writeTimeoutMs`. */
  get writeLimit(): { maxTimeMS?: number } {
    const { writeMs } = this.connected;
    return writeMs === undefined ? {} : { maxTimeMS: writeMs };
  }

  /** Closes the connection. */
  protected async shut(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    await connected?.client.close();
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
  collection(name: string): MongoCollection {
    return new MongoCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.connected.db.command({ ping: 1 });
    } catch (e) {
      throw mapError(e, { connection: this.name, driver: this.tech, op: 'ping' });
    }
  }

  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    const session = this.native.startSession();
    try {
      // The driver runs the work again on a transient error, as Couchbase does.
      return await session.withTransaction(() => work(new MongoTransaction(this, session)));
    } catch (e) {
      const { MongoError } = mongodbSdk.get();
      const isAmbiguous = e instanceof MongoError && e.hasErrorLabel(UNKNOWN_COMMIT);
      throw mapError(e, {
        connection: this.name,
        driver: this.tech,
        op: 'transaction',
        ...(isAmbiguous ? { isAmbiguous } : {}),
      });
    } finally {
      await session.endSession();
    }
  }
}

/** The work of a MongoDB transaction; every call goes through its session. */
class MongoTransaction implements DocumentTransaction {
  private readonly _store: DocumentMongodb;
  private readonly _session: ClientSession;
  private readonly _reads = new WeakSet<DocumentRecord>();

  constructor(store: DocumentMongodb, session: ClientSession) {
    this._store = store;
    this._session = session;
  }

  async get(collection: DocumentCollection, key: string): Promise<DocumentRecord | undefined> {
    const found = await this._call(collection, key, () =>
      this._native(collection).findOne({ _id: key }, { session: this._session }),
    );
    if (found === null) {
      return undefined;
    }
    const record = toRecord(found);
    this._reads.add(record);
    return record;
  }

  async insert(collection: DocumentCollection, key: string, value: DocumentValue): Promise<void> {
    checkFields(Object.keys(value), collection.name);
    await this._call(collection, key, () =>
      this._native(collection).insertOne(
        { ...value, _id: key, _cas: newCas() },
        { ...this._store.writeLimit, session: this._session },
      ),
    );
  }

  async replace(
    collection: DocumentCollection,
    record: DocumentRecord,
    value: DocumentValue,
  ): Promise<void> {
    checkFields(Object.keys(value), collection.name);
    const filter = this._read(collection, record);
    const result = await this._call(collection, record.key, () =>
      this._native(collection).replaceOne(
        filter,
        { ...value, _cas: newCas() },
        { ...this._store.writeLimit, session: this._session },
      ),
    );
    if (result.matchedCount === 0) {
      throw new DocumentChangedError({ key: record.key, collection: collection.name });
    }
  }

  async remove(collection: DocumentCollection, record: DocumentRecord): Promise<void> {
    const filter = this._read(collection, record);
    const result = await this._call(collection, record.key, () =>
      this._native(collection).deleteOne(filter, {
        ...this._store.writeLimit,
        session: this._session,
      }),
    );
    if (result.deletedCount === 0) {
      throw new DocumentChangedError({ key: record.key, collection: collection.name });
    }
  }

  private _native(collection: DocumentCollection): Collection<MongoDocument> {
    return (collection as MongoCollection).native;
  }

  /** The filter of a record read by this transaction, guarded by its CAS. */
  private _read(collection: DocumentCollection, record: DocumentRecord): Filter<MongoDocument> {
    if (!this._reads.has(record)) {
      throw new DeveloperError(
        'leyyo.document.mongodb.not-read',
        `A transaction replaces or removes a record of the collection "${collection.name}" it did not read`,
        {
          key: record.key,
          collection: collection.name,
          hint: 'A transaction replaces or removes only what it read itself, under the version it read; a record read outside it has none.',
          fix: 'Read the record with tx.get(collection, key) inside the work and pass that record to tx.replace(...) or tx.remove(...).',
        },
      );
    }
    return { _id: record.key, _cas: record.cas ?? { $exists: false } };
  }

  private async _call<T>(
    collection: DocumentCollection,
    key: string,
    call: () => Promise<T>,
  ): Promise<T> {
    const params = {
      connection: this._store.name,
      driver: this._store.tech,
      collection: collection.name,
      op: 'transaction',
      key,
    };
    try {
      // A write that runs out of time here is no ambiguous one: the transaction is aborted.
      return await this._store.limited(true, params, call);
    } catch (e) {
      // Left as it is: `withTransaction` runs the work again only for its own error with this
      // mark, and `runTransaction` maps the last one.
      const { MongoError } = mongodbSdk.get();
      if (e instanceof MongoError && e.hasErrorLabel(TRANSIENT_TRANSACTION)) {
        throw e;
      }
      throw mapError(e, params);
    }
  }
}

/** A collection of `DocumentMongodb`. */
export class MongoCollection extends DocumentCollection<Collection<MongoDocument>> {
  private readonly _store: DocumentMongodb;

  /** Takes the store and the name. */
  constructor(store: DocumentMongodb, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The collection of the library. */
  get native(): Collection<MongoDocument> {
    return this._store.connected.db.collection<MongoDocument>(this.name);
  }

  /**
   * Creates the collection unless it exists. MongoDB makes one on the first write too, but not
   * inside a transaction on every version, so a command makes it first.
   */
  protected override async writeCollection(): Promise<void> {
    try {
      await this._store.connected.db.createCollection(this.name);
    } catch (e) {
      if (!(e instanceof mongodbSdk.get().MongoServerError && e.code === NAMESPACE_EXISTS)) {
        throw mapError(e, {
          connection: this._store.name,
          driver: this._store.tech,
          collection: this.name,
          op: 'ensureCollection',
        });
      }
    }
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const found = await this._call('get', key, () =>
      this.native.findOne({ _id: key }, this._limit),
    );
    return found === null ? undefined : toRecord(found);
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    const found = await this._call('getMany', undefined, () =>
      this.native.find({ _id: { $in: [...keys] } }, this._limit).toArray(),
    );
    const byId = new Map(found.map((d) => [d._id, toRecord(d)]));
    return keys.map((k) => byId.get(k));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return this._call(
      'exists',
      key,
      async () =>
        (await this.native.countDocuments({ _id: key }, { ...this._limit, limit: 1 })) > 0,
    );
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    checkFields(Object.keys(value), this.name);
    const cas = newCas();
    await this._write('insert', key, () =>
      this.native.insertOne({ ...value, _id: key, _cas: cas }, this._store.writeLimit),
    );
    return cas;
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    checkFields(Object.keys(value), this.name);
    const cas = newCas();
    const result = await this._write('replace', key, () =>
      this.native.replaceOne(
        byKey(key, options.cas),
        { ...value, _cas: cas },
        this._store.writeLimit,
      ),
    );
    await this._matched(key, result.matchedCount);
    return cas;
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    checkFields(Object.keys(value), this.name);
    const cas = newCas();
    await this._write('upsert', key, () =>
      this.native.replaceOne(
        { _id: key },
        { ...value, _cas: cas },
        { ...this._store.writeLimit, upsert: true },
      ),
    );
    return cas;
  }

  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    const set = patch.set ?? {};
    const unset = patch.unset ?? [];
    checkFields([...Object.keys(set), ...unset], this.name);
    const cas = newCas();
    const update = {
      $set: { ...set, _cas: cas },
      ...(unset.length === 0 ? {} : { $unset: Object.fromEntries(unset.map((p) => [p, ''])) }),
    };
    const result = await this._write('patch', key, () =>
      this.native.updateOne(byKey(key, options.cas), update, this._store.writeLimit),
    );
    await this._matched(key, result.matchedCount);
    return cas;
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    const result = await this._write('remove', key, () =>
      this.native.deleteOne(byKey(key, options.cas), this._store.writeLimit),
    );
    await this._matched(key, result.deletedCount);
  }

  /**
   * A counter is a document `{ value }`; the update runs on the server, so it is atomic. Only a
   * counter (a number in `value` and no other field) is updated; on any other document the upsert
   * meets the key and the increment is refused with `DocumentNotCounterError`.
   */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    // $jsonSchema, not $expr: MongoDB refuses $expr in the query of an upsert.
    const counter: Filter<MongoDocument> = {
      _id: key,
      $jsonSchema: {
        required: ['value'],
        properties: { _id: {}, _cas: {}, value: { bsonType: 'number' } },
        additionalProperties: false,
      },
    };
    const update = [
      {
        $set: {
          value: {
            $cond: [
              { $eq: [{ $type: '$value' }, 'missing'] },
              initial,
              { $add: ['$value', delta] },
            ],
          },
          _cas: newCas(),
        },
      },
    ];
    const run = (): Promise<MongoDocument | null> =>
      this.native.findOneAndUpdate(counter, update, {
        ...this._store.writeLimit,
        upsert: true,
        returnDocument: 'after',
      });
    const found = await this._write('increment', key, async () => {
      try {
        return await run();
      } catch (e) {
        // Two first increments race to insert; the loser adds to the winner's counter. When the
        // key meets a document again, that one is not a counter.
        if (e instanceof mongodbSdk.get().MongoServerError && e.code === DUPLICATE_KEY) {
          try {
            return await run();
          } catch (again) {
            if (
              again instanceof mongodbSdk.get().MongoServerError &&
              again.code === DUPLICATE_KEY
            ) {
              throw new DocumentNotCounterError({ key, collection: this.name });
            }
            throw again;
          }
        }
        throw e;
      }
    });
    return found?.['value'] as number;
  }

  /**
   * A place of scalars is read by a filter (`MongoFilter.after`); one with a list or an object is
   * left to the base, which reads in the order of the sort past the place.
   */
  protected override canSeek(query: DocumentQuery): boolean {
    return query.after !== undefined && new MongoFilter().isSeekable(query.after);
  }

  /** MongoDB sorts a missing field and `null` as one place. */
  protected override orderValue(value: unknown): unknown {
    return value ?? null;
  }

  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    // MongoDB reads a limit of 0 as no limit.
    if (query.limit === 0) {
      return [];
    }
    const builder = new MongoFilter();
    const conditions = builder.filter(query.where ?? []);
    // A keyset page: strictly after the place, in the order of the sort below.
    const filter =
      query.after === undefined
        ? conditions
        : { $and: [conditions, builder.after(query.orderBy ?? [], query.after)] };
    // The key breaks ties, so pages of one order never overlap or skip a document; in the
    // direction of the last term, so an index `{ path: 1, _id: 1 }` gives both directions.
    const sort = {
      ...Object.fromEntries(
        (query.orderBy ?? []).map((o) => [o.path, o.direction === 'asc' ? 1 : -1] as const),
      ),
      _id:
        documentMatcher.keyDirection(query.orderBy ?? []) === 'asc' ? (1 as const) : (-1 as const),
    };
    const found = await this._call('query', undefined, () =>
      this.native
        .find(filter, {
          ...this._limitOf(query.where),
          sort,
          ...(query.select === undefined
            ? {}
            : {
                projection: Object.fromEntries(
                  ['_cas', ...documentMatcher.selectPaths(query.select)].map(
                    (p) => [p, 1] as const,
                  ),
                ),
              }),
          ...(query.offset === undefined ? {} : { skip: query.offset }),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
        })
        .toArray(),
    );
    return found.map((d) => toRecord(d));
  }

  protected async readCount(where: readonly DocumentWhere[]): Promise<number> {
    const filter = new MongoFilter().filter(where);
    return this._call('query', undefined, () =>
      this.native.countDocuments(filter, this._limitOf(where)),
    );
  }

  protected async readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    const builder = new MongoFilter();
    const values = query.values.map((v, i) => builder.accumulators(v, i));
    const id =
      query.groupBy.length === 0
        ? null
        : Object.fromEntries(
            query.groupBy.map((p, i) => [
              `g${String(i)}`,
              { $ifNull: [builder.path(p, '$$CURRENT'), null] },
            ]),
          );
    // A sum without a number in its group is null, like the other values.
    const sums = Object.fromEntries(
      query.values.flatMap((v, i) =>
        v.fn === 'sum' && v.path !== undefined
          ? [[`a${String(i)}`, { $cond: [{ $gt: [`$n${String(i)}`, 0] }, `$a${String(i)}`, null] }]]
          : [],
      ),
    );
    const grouped: Document[] = [
      { $match: builder.filter(query.where ?? []) },
      { $group: Object.assign({ _id: id }, ...values) as Document },
      ...(Object.keys(sums).length === 0 ? [] : [{ $set: sums }]),
    ];
    const toGroup = (r: Document): DocumentGroup => ({
      keys: query.groupBy.map((_p, i): unknown => (r['_id'] as Document)[`g${String(i)}`] ?? null),
      values: Object.fromEntries(
        query.values.map((v, i) => {
          const value: unknown = r[`a${String(i)}`];
          return [v.as, typeof value === 'number' ? value : null];
        }),
      ),
    });
    if (query.groupBy.length === 0) {
      return this._whole(query, grouped, toGroup);
    }
    const having = (query.having ?? []).map((h) => ({
      $let: {
        vars: { x: `$a${String(query.values.findIndex((v) => v.as === h.as))}` },
        in: builder.compare('$$x', h),
      },
    }));
    const sorts = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      const field =
        at === -1
          ? `a${String(query.values.findIndex((v) => v.as === o.by))}`
          : `_id.g${String(at)}`;
      return [field, o.direction === 'asc' ? 1 : -1] as const;
    });
    // The group keys name a group, so they end an order or a window: `$sort` gives documents that
    // are equal in its fields in any order, and pages of groups would skip or repeat one.
    if (documentMatcher.hasGroupOrder(query)) {
      const named = new Set(sorts.map(([field]) => field));
      sorts.push(
        ...query.groupBy.flatMap((_p, i) =>
          named.has(`_id.g${String(i)}`) ? [] : [[`_id.g${String(i)}`, 1] as const],
        ),
      );
    }
    const sort = Object.fromEntries(sorts);
    const window: Document[] = [
      ...(Object.keys(sort).length === 0 ? [] : [{ $sort: sort }]),
      { $skip: query.offset ?? 0 },
      ...(query.limit === undefined ? [] : [{ $limit: query.limit }]),
    ];
    const [result] = await this._call('query', undefined, () =>
      this.native
        .aggregate<{ rows: Document[]; total: { n: number }[] }>(
          [
            ...grouped,
            ...(having.length === 0 ? [] : [{ $match: { $expr: { $and: having } } }]),
            {
              $facet: {
                rows: query.limit === 0 ? [{ $limit: 1 }, { $skip: 1 }] : window,
                total: [{ $count: 'n' }],
              },
            },
          ],
          this._limitOf(query.where),
        )
        .toArray(),
    );
    return {
      groups: (result?.rows ?? []).map(toGroup),
      total: result?.total[0]?.n ?? 0,
    };
  }

  /**
   * An index of the fields, ended with `_id` where it can be (`canEndWithKey`), so an ordered page
   * is read from it in both directions; on a list field (`isList`) MongoDB makes it a multikey
   * index itself. When the server refuses the index with `_id` because of one that exists, the
   * declared fields alone are asked for, as before 2026-12-24: an older index of this name is kept
   * with a warning, and one that differs in anything else fails as it always did.
   */
  protected async writeIndex(index: DocumentIndex): Promise<void> {
    const filter = new MongoFilter();
    const partial = index.unique === true ? filter.uniquePartial(index) : filter.partial(index);
    const options = {
      name: index.name,
      ...(index.unique === true ? { unique: true } : {}),
      ...(partial === undefined ? {} : { partialFilterExpression: partial }),
    };
    const declared: Record<string, 1> = Object.fromEntries(
      index.fields.map((f) => [f, 1 as const]),
    );
    const make = (keys: Record<string, 1>): Promise<unknown> =>
      this._index(() => this.native.createIndex(keys, options, undefined));
    if (
      !this.canEndWithKey(index) ||
      declared['_id'] !== undefined ||
      Object.keys(declared).length >= MAX_INDEX_KEYS
    ) {
      await make(declared);
      return;
    }
    const keys: Record<string, 1> = { ...declared, _id: 1 };
    try {
      await make(keys);
    } catch (e) {
      if (!INDEX_CONFLICTS.includes((e as { code?: unknown }).code)) {
        throw e;
      }
      await make(declared);
      this.warnIndexWithoutKey(index, '_id', await this._indexOf(keys, index.name));
    }
  }

  /**
   * The name of another index of exactly these keys, for the warning; `undefined` without one, or
   * when the user may not list the indexes (the index itself is there by now).
   */
  private async _indexOf(keys: Record<string, 1>, except: string): Promise<string | undefined> {
    const wanted = JSON.stringify(Object.entries(keys));
    const found = await this.native.indexes().catch(() => []);
    return found.find((i) => i.name !== except && JSON.stringify(Object.entries(i.key)) === wanted)
      ?.name;
  }

  /**
   * Groups of all the documents: MongoDB gives no group when nothing matches, while the contract
   * gives one with a count of 0. The one group goes through HAVING and the window here.
   */
  private async _whole(
    query: DocumentGroupQuery,
    grouped: Document[],
    toGroup: (r: Document) => DocumentGroup,
  ): Promise<DocumentGroupResult> {
    const rows = await this._call('query', undefined, () =>
      this.native.aggregate(grouped, this._limitOf(query.where)).toArray(),
    );
    const group =
      rows[0] === undefined
        ? {
            keys: [],
            values: Object.fromEntries(
              query.values.map((v) => [v.as, v.fn === 'count' ? 0 : null]),
            ),
          }
        : toGroup(rows[0]);
    const isKept = (query.having ?? []).every((h) => this._having(group.values[h.as] ?? null, h));
    const offset = query.offset ?? 0;
    const limit = query.limit ?? 1;
    return {
      groups: isKept && offset === 0 && limit > 0 ? [group] : [],
      total: isKept ? 1 : 0,
    };
  }

  /** A HAVING condition on a value of a group. */
  private _having(value: number | null, having: DocumentHaving): boolean {
    const [first = 0, second = 0] = (having.values ?? []) as number[];
    if (having.op === 'null') {
      return value === null;
    }
    if (value === null) {
      return false;
    }
    switch (having.op) {
      case 'not-null':
        return true;
      case 'eq':
        return value === first;
      case 'not-eq':
        return value !== first;
      case 'gt':
        return value > first;
      case 'gte':
        return value >= first;
      case 'lt':
        return value < first;
      case 'lte':
        return value <= first;
      case 'between':
        return value >= first && value <= second;
      case 'not-between':
        return value < first || value > second;
      // The checks of the base let no other operator into a HAVING.
      case 'undefined':
      case 'not-undefined':
      case 'true':
      case 'false':
      case 'empty-array':
      case 'not-empty-array':
      case 'starts':
      case 'not-starts':
      case 'ends':
      case 'not-ends':
      case 'matches':
      case 'not-matches':
      case 'contains':
      case 'not-contains':
      case 'in':
      case 'not-in':
      case 'includes':
      case 'not-includes':
      case 'intersects':
      case 'not-intersects':
      case 'exists':
      case 'not-exists':
        return false;
    }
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

  /**
   * The server's limit of a query, `{ maxTimeMS }` from `queryTimeoutMs`: the server stops a
   * query that ran out of it, also after the caller gave up (a socket timeout), and the cursor's
   * later batches (`getMore`) count against the same limit.
   */
  private get _limit(): { maxTimeMS?: number } {
    const { maxTimeMs } = this._store.connected;
    return maxTimeMs === undefined ? {} : { maxTimeMS: maxTimeMs };
  }

  /**
   * The server's limit of a query with conditions: `_limit`, and for a query with a regular
   * expression (`queryCheck.hasRegex`) no more than the time left of the call
   * (`callDeadline.remainingMs`, at least 1 ms, as `0` means none): the server stops a caller's
   * expression once nobody waits for its answer (`DocumentTimeoutError`, 504), not only at the
   * match limit of PCRE, which counts per document (`DocumentRegexLimitError`, 422).
   */
  private _limitOf(where: readonly DocumentWhere[] | undefined): { maxTimeMS?: number } {
    const limit = this._limit;
    const left = callDeadline.remainingMs;
    if (left === undefined || !queryCheck.hasRegex(where)) {
      return limit;
    }
    return { maxTimeMS: Math.max(1, Math.ceil(Math.min(left, limit.maxTimeMS ?? left))) };
  }

  /** A read, within its limit. */
  private async _call<T>(op: string, key: string | undefined, call: () => Promise<T>): Promise<T> {
    const params = this._params(op, key);
    try {
      return await this._store.limited(false, params, call);
    } catch (e) {
      throw mapError(e, params);
    }
  }

  /**
   * The build of an index: as long as the socket limit lets it, then it may go on on the server.
   */
  private async _index<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw ambiguousOf(e, this._params('ensureIndex'));
    }
  }

  /** A write of a document, within `writeTimeoutMs`; one out of time may have happened. */
  private async _write<T>(op: string, key: string, call: () => Promise<T>): Promise<T> {
    const params = this._params(op, key);
    try {
      return await this._store.limited(true, params, call);
    } catch (e) {
      throw ambiguousOf(e, params);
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
}

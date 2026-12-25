import { BaseError, DeveloperError, networkErrors, transportPolicy } from '@leyyo/core';
import {
  DocumentAuthenticationError,
  DocumentBase,
  DocumentChangedError,
  DocumentCollection,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
  DocumentQuotaError,
  DocumentSetup,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documentMatcher,
  type DocumentCapabilities,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentIndex,
  type DocumentOrder,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentSettings,
  type DocumentSplit,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
  type DocumentOpened,
} from '@leyyo/document';
import type { Configuration, DocumentScope, ServerScope } from 'nano';
import {
  DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentCouchdbConfig,
  type DocumentCouchdbOptions,
} from './config/couchdb.config.ts';
import { BODY, couchdbMango, type MangoSelector } from './mango.ts';

/**
 * What `.native(...)` takes: `nano`'s own configuration without the address, e.g. an undici
 * `Dispatcher` (`agentOptions`) for the pool or TLS of the requests, or headers. The options of the
 * store win over it: `url` always, `Authorization` when the options have a user.
 */
export type DocumentCouchdbNative = Partial<Omit<Configuration, 'url' | 'parseUrl'>>;

/** The setup of `DocumentCouchdb`: `.configure(...)`, `.native(...)` with `nano`'s configuration, `.attach()`. */
export class DocumentCouchdbSetup extends DocumentSetup<
  DocumentCouchdb,
  DocumentCouchdbOptions,
  DocumentCouchdbOptions,
  DocumentCouchdbNative
> {}

/** A request of `nano` (`request` of its server scope), with the signal it passes to `fetch`. */
export interface CouchdbRequest {
  readonly method?: 'get' | 'head' | 'put' | 'post' | 'delete';
  /** Below the server, or below the database when `db` is given; already encoded. */
  readonly path?: string;
  readonly db?: string;
  readonly qs?: Readonly<Record<string, string | number | boolean>>;
  readonly body?: unknown;
}

/** A document as CouchDB keeps it: the id, the revision, the collection, the key and the body. */
interface CouchDoc {
  readonly _id: string;
  readonly _rev?: string;
  readonly c?: string;
  readonly k: string;
  readonly v?: DocumentValue;
}

/** A row of `_all_docs` with `include_docs`. */
interface AllDocsRow {
  readonly key: string;
  readonly doc?: CouchDoc | null;
  readonly error?: string;
}

// The documents of one Mango page: large enough to keep the round trips few, small enough for a
// page to stay a few megabytes.
const PAGE = 1000;
// The keys of one `_all_docs` request.
const KEYS_PER_READ = 500;
// Tries of a write that read the revision itself, when another write gets in between.
const MAX_TRIES = 10;
// Tries of a counter step under contention; each try is a read and a write.
const MAX_COUNTER_TRIES = 50;
// The waits between the tries of an index whose design document another pod writes, in ms.
const INDEX_WAITS_MS = [50, 100, 200, 400, 800];
// A database name CouchDB takes.
const DATABASE = /^[a-z][a-z0-9_$()+/-]*$/;
// How `nano` rejects when `fetch` failed: no status, the cause only in the message.
const SOCKET_FAILURE = 'error happened in your connection';
// The index of the collection field, made by `ensureCollection`.
const COLLECTION_INDEX = 'leyyo_c';

/** The status code of a `nano` error, or `undefined`. */
function statusOf(e: unknown): number | undefined {
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { statusCode?: unknown }).statusCode : undefined;
  return typeof code === 'number' ? code : undefined;
}

/** CouchDB's own name of an error (`conflict`, `not_found`, `unauthorized`), or `undefined`. */
function reasonOf(e: unknown): string | undefined {
  const reason: unknown =
    typeof e === 'object' && e !== null ? (e as { error?: unknown }).error : undefined;
  return typeof reason === 'string' ? reason : undefined;
}

/** Whether the request never reached the server: `fetch` failed, or a socket error of Node.js. */
function isSocketFailure(e: unknown): boolean {
  if (!(e instanceof Error) || statusOf(e) !== undefined) {
    return false;
  }
  const code: unknown = (e as { code?: unknown }).code;
  return (
    e.message.startsWith(SOCKET_FAILURE) ||
    e.message === 'fetch failed' ||
    (typeof code === 'string' && networkErrors.codes.has(code))
  );
}

/** Turns an error of `nano` into the error of the document base; unknown ones stay as they are. */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  if (e instanceof BaseError) {
    return e;
  }
  const status = statusOf(e);
  const reason = reasonOf(e);
  const given = reason === undefined ? params : { ...params, reason };
  if (status === 401 || status === 403) {
    return DocumentAuthenticationError.from(e, given);
  }
  if (status === 408) {
    return DocumentTimeoutError.from(e, given);
  }
  // A server that answers is reached (dsr.10.1): a 503 is a busy moment, like a 429.
  if (status === 429 || status === 503) {
    return DocumentQuotaError.from(e, given);
  }
  if (status === 409) {
    return DocumentConflictError.from(e, given);
  }
  if (isSocketFailure(e)) {
    return DocumentUnavailableError.from(e, given);
  }
  return e;
}

/**
 * How long refused credentials are not sent again: an open meanwhile fails with the same error.
 * CouchDB locks an account for everyone at the address of its caller after 5 refusals in 5 minutes
 * (`[chttpd_auth_lockout]`), and every use of a closed store tries to open it.
 */
const REFUSED_WAIT_MS = 120_000;

/** A document as a record. */
function toRecord(doc: CouchDoc): DocumentRecord {
  return { key: doc.k, value: doc.v ?? {}, ...(doc._rev === undefined ? {} : { cas: doc._rev }) };
}

/**
 * A document store on Apache CouchDB 3, through Apache's `nano`:
 * `DocumentCouchdb.create().configure(DOCUMENT_COUCHDB_CONFIG).attach()` reads
 * `DOCUMENT_COUCHDB_*`, `.configure({ url, username, password, database })` takes the options.
 * Every collection of the store lives in one database: a document is `{ _id, _rev, c, k, v }`, its
 * id `{collection}:{key}` (so it never starts with `_`, which CouchDB keeps for itself), the body in
 * `v` (CouchDB refuses fields of its own starting with `_` at the top). The CAS is `_rev`. Queries
 * are Mango (`_find`); there are no transactions (design D6).
 */
export class DocumentCouchdb extends DocumentBase<ServerScope, DocumentCouchdbOptions> {
  private readonly _library: DocumentCouchdbNative;
  private _server: ServerScope | undefined;
  /** The last open whose credentials were refused. */
  private _refusal:
    | { readonly cause: unknown; readonly params: Record<string, unknown>; readonly at: number }
    | undefined;

  /** The setup of a CouchDB store. */
  static create(name?: string): DocumentCouchdbSetup {
    return new DocumentCouchdbSetup(
      name,
      (settings, n, library) => new DocumentCouchdb(n, settings, library),
      DocumentCouchdbConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentCouchdbOptions, DocumentCouchdbOptions>,
    library: DocumentCouchdbNative | undefined,
  ) {
    super('couchdb', name, settings, library);
    this._library = library ?? {};
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`,
   * `leyyo.document.couchdb.credentials-in-url`.
   */
  protected override toOptions(values: DocumentCouchdbOptions): DocumentCouchdbOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback the
   * url is `https://` unless it has an exception (`insecure`). The credentials go with every
   * request, so they never stand in the url, which errors and logs show.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`,
   * `leyyo.document.couchdb.credentials-in-url`.
   */
  private _checkTransport(options: DocumentCouchdbOptions): void {
    const url = options.url.trim();
    if (url === '') {
      // No url: the store refuses it when it opens.
      return;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(url)) {
      throw new DeveloperError(
        'leyyo.document.couchdb.credentials-in-url',
        `The url of the CouchDB store "${this.name}" holds credentials`,
        {
          connection: this.name,
          driver: this.tech,
          op: 'configure',
          hint: 'The url goes into errors, logs and the health output; a user and a password in it would go there too.',
          fix: 'Give the url without user:password@ and the credentials as username and password (DOCUMENT_COUCHDB_USERNAME, DOCUMENT_COUCHDB_PASSWORD).',
        },
      );
    }
    transportPolicy.check({
      kind: 'couchdb',
      name: this.name,
      address: url,
      tls: /^https:/i.test(url) ? 'verified' : 'none',
      hasCredentials: options.username !== undefined,
      insecure: options.insecure,
      setting: 'DOCUMENT_COUCHDB_URL (https://), or DOCUMENT_COUCHDB_INSECURE_REASON',
    });
  }

  /**
   * The server scope of `nano`.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get native(): ServerScope {
    if (this._server === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The CouchDB client of the store "${this.name}" exists once the store is connected`,
        {
          connection: this.name,
          driver: this.tech,
          op: 'native',
          hint: 'A store opens at bootstrap when it is eager, else on its first call; before that, and after close, native has nothing to give.',
          fix: `Await connect() of the "${this.name}" store before reading native, read it after a call, check isConnected first, or open it at start with .configure({ ..., eager: true }) (DOCUMENT_EAGER=true).`,
        },
      );
    }
    return this._server;
  }

  /** The database of every collection of the store. */
  get database(): string {
    return this.resolved().database;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._server !== undefined;
  }

  /** No transactions, no unique indexes, dates as ISO strings. */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: false, hasDateType: false };
  }

  /**
   * Creates the client and asks the server for its welcome (`GET /`), so a store that cannot be
   * reached fails here. The database is made by `ensureCollection`.
   * @throws {ConfigLoadError} when the config of the store is missing or wrong.
   * @throws {DeveloperError} `leyyo.document.couchdb.invalid-database`.
   * @throws {DocumentUnavailableError} When the server does not answer.
   */
  protected async open(signal?: AbortSignal): Promise<DocumentOpened | undefined> {
    if (this._server !== undefined) {
      return undefined;
    }
    const { url, username, password, database } = this.resolved();
    if (!DATABASE.test(database)) {
      throw new DeveloperError(
        'leyyo.document.couchdb.invalid-database',
        `The database "${database}" of the CouchDB store "${this.name}" is not a CouchDB database name`,
        {
          connection: this.name,
          driver: this.tech,
          op: 'connect',
          database,
          hint: 'CouchDB takes database names of lowercase letters, digits and _ $ ( ) + - /, starting with a letter.',
          fix: 'Give a lowercase database name, e.g. DOCUMENT_COUCHDB_DATABASE=orders or .configure({ ..., database: "orders" }).',
        },
      );
    }
    const given = this._library;
    const headers: Record<string, string> = { ...(given.headers as Record<string, string>) };
    if (username !== undefined) {
      const basic = Buffer.from(`${username}:${password ?? ''}`, 'utf8').toString('base64');
      headers['Authorization'] = `Basic ${basic}`;
    }
    const refusal = this._refusal;
    if (refusal !== undefined && performance.now() - refusal.at < REFUSED_WAIT_MS) {
      throw DocumentAuthenticationError.from(refusal.cause, refusal.params);
    }
    // Loaded on the first open (Node keeps it once loaded): importing the driver loads no client.
    const { default: create } = await import('nano');
    // parseUrl: false keeps the path of a proxy in the url; it is never a database.
    const server = create({ ...given, url, parseUrl: false, headers });
    try {
      await this._send(server, 'connect', {}, { connection: this.name, driver: this.tech }, signal);
    } catch (e) {
      const params = { connection: this.name, driver: this.tech, op: 'connect' };
      const mapped = mapError(e, params);
      // Refused credentials are no server that is away.
      if (mapped instanceof DocumentAuthenticationError) {
        this._refusal = { cause: e, params: mapped.params, at: performance.now() };
        throw mapped;
      }
      throw DocumentUnavailableError.from(e, params);
    }
    return {
      keep: () => {
        this._refusal = undefined;
        this._server = server;
      },
      close: () => undefined,
    };
  }

  /** Forgets the client; `fetch` keeps no connection of the store's own to close. */
  protected shut(): Promise<void> {
    this._server = undefined;
    return Promise.resolve();
  }

  /**
   * The error of the document base for an error of `nano`, as the calls of the store map it; one
   * it does not know stays as it is. Only `DocumentUnavailableError` marks an optional store down.
   */
  mapError(e: unknown, op: string): unknown {
    return mapError(e, { connection: this.name, driver: this.tech, op });
  }

  /**
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  collection(name: string): CouchdbCollection {
    return new CouchdbCollection(this, name);
  }

  /**
   * Sends a request of the store or one of its collections within `requestTimeoutMs`. A request
   * that runs out is `DocumentTimeoutError`, with `isAmbiguous: true` for a write; any other error
   * comes as `nano` gave it, its status in `statusCode`.
   * @param op the operation, for the errors.
   * @param request what to send.
   * @param params what the errors carry besides `op`.
   * @param isWrite whether the request changes data.
   * @throws {DocumentTimeoutError} When it runs out of time.
   */
  async send<T>(
    op: string,
    request: CouchdbRequest,
    params: Record<string, unknown>,
    isWrite = false,
  ): Promise<T> {
    return this._send<T>(this.native, op, request, params, undefined, isWrite);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.send('ping', {}, { connection: this.name, driver: this.tech });
    } catch (e) {
      throw mapError(e, { connection: this.name, driver: this.tech, op: 'ping' });
    }
  }

  /**
   * Never called: the store reports no transactions, so the base refuses them first.
   * @throws {DeveloperError} `leyyo.document.no-transactions`.
   */
  protected runTransaction<T>(): Promise<T> {
    return Promise.reject(
      new DeveloperError(
        'leyyo.document.no-transactions',
        `The document store "${this.name}" (${this.tech}) has no transactions`,
        {
          connection: this.name,
          driver: this.tech,
          op: 'transaction',
          hint: 'CouchDB writes one document atomically, never several; capabilities say hasTransactions: false.',
          fix: 'Check store.capabilities.hasTransactions before calling transaction(...), or write the documents one by one with CAS checks.',
        },
      ),
    );
  }

  /** Sends a request through `server` with the time limit of the store and the given signal. */
  private async _send<T>(
    server: ServerScope,
    op: string,
    request: CouchdbRequest,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    isWrite = false,
  ): Promise<T> {
    const limitMs = this.resolved().requestTimeoutMs ?? DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS;
    const timer = limitMs > 0 ? AbortSignal.timeout(limitMs) : undefined;
    const signals = [signal, timer].filter((s): s is AbortSignal => s !== undefined);
    const given = signals.length === 0 ? {} : { signal: AbortSignal.any(signals) };
    try {
      // `nano` passes `signal` on to `fetch`.
      return (await server.request({ path: '', ...request, ...given })) as T;
    } catch (e) {
      if (timer?.aborted === true) {
        throw DocumentTimeoutError.from(e, {
          ...params,
          op,
          timeoutMs: limitMs,
          ...(isWrite ? { isAmbiguous: true } : {}),
        });
      }
      throw e;
    }
  }
}

/**
 * A collection of `DocumentCouchdb`: the documents of the store's database whose `c` is its name.
 */
export class CouchdbCollection extends DocumentCollection<DocumentScope<unknown>> {
  private readonly _store: DocumentCouchdb;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  constructor(store: DocumentCouchdb, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The database of the store in `nano`, shared by all its collections. */
  get native(): DocumentScope<unknown> {
    return this._store.native.use(this._store.database);
  }

  /** The id of a key's document: `{collection}:{key}`. */
  idOf(key: string): string {
    return `${this.name}:${key}`;
  }

  /** The documents of the collection's database as CouchDB keeps them. */
  docOf(key: string, value: DocumentValue, rev?: string): CouchDoc {
    return {
      _id: this.idOf(key),
      ...(rev === undefined ? {} : { _rev: rev }),
      c: this.name,
      k: key,
      [BODY]: value,
    };
  }

  /**
   * Creates the database unless it exists, and the index of the collection field, which every
   * query of a collection uses.
   */
  protected override async writeCollection(): Promise<void> {
    try {
      await this._raw('ensureCollection', { method: 'put', path: '' }, undefined, true);
    } catch (e) {
      // 412: the database exists.
      if (statusOf(e) !== 412) {
        throw this._map(e, 'ensureCollection');
      }
    }
    await this._index('ensureCollection', ['c'], COLLECTION_INDEX);
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    try {
      return toRecord(await this._raw<CouchDoc>('get', { path: this._path(key) }, key));
    } catch (e) {
      if (statusOf(e) === 404) {
        return undefined;
      }
      throw this._map(e, 'get', key);
    }
  }

  /** The keys through `_all_docs`, at most 500 per request. */
  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    const found = new Map<string, DocumentRecord>();
    for (let start = 0; start < keys.length; start += KEYS_PER_READ) {
      const ids = [...new Set(keys.slice(start, start + KEYS_PER_READ).map((k) => this.idOf(k)))];
      const answer = await this._call<{ rows?: AllDocsRow[] }>('getMany', {
        method: 'post',
        path: '_all_docs',
        qs: { include_docs: true },
        body: { keys: ids },
      });
      for (const row of answer.rows ?? []) {
        if (row.doc !== undefined && row.doc !== null) {
          found.set(row.key, toRecord(row.doc));
        }
      }
    }
    return keys.map((k) => found.get(this.idOf(k)));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return (await this._revOf(key, 'exists')) !== undefined;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    try {
      return await this._put(key, value, undefined, 'insert');
    } catch (e) {
      if (statusOf(e) === 409) {
        throw new DocumentExistsError(this._params('insert', key));
      }
      throw this._map(e, 'insert', key);
    }
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    if (options.cas !== undefined) {
      return this._putAt(key, value, options.cas, 'replace');
    }
    return this._retried('replace', key, async () => {
      const rev = await this._revOf(key, 'replace');
      if (rev === undefined) {
        throw new DocumentMissingError(this._params('replace', key));
      }
      return this._put(key, value, rev, 'replace');
    });
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._retried('upsert', key, async () =>
      this._put(key, value, await this._revOf(key, 'upsert'), 'upsert'),
    );
  }

  /** Reads the document, applies the patch and writes it back under the revision it read. */
  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this.rewritePatch(key, patch, options, (value, cas) =>
      this._putAt(key, value, cas, 'patch'),
    );
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    if (options.cas !== undefined) {
      await this._removeAt(key, options.cas);
      return;
    }
    await this._retried('remove', key, async () => {
      const rev = await this._revOf(key, 'remove');
      if (rev === undefined) {
        throw new DocumentMissingError(this._params('remove', key));
      }
      await this._raw(
        'remove',
        { method: 'delete', path: this._path(key), qs: { rev } },
        key,
        true,
      );
    });
  }

  /**
   * A counter is a document `{ value }`, read and written back under its revision; another write
   * in between makes it read again, up to 50 times.
   * @throws {DocumentNotCounterError} When the document is not a counter.
   * @throws {DocumentConflictError} When other writes got in the way every time.
   */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    for (let attempt = 1; attempt <= MAX_COUNTER_TRIES; attempt++) {
      const found = await this.readOne(key);
      const value = found === undefined ? initial : found.value['value'];
      if (typeof value !== 'number') {
        throw new DocumentNotCounterError(this._params('increment', key));
      }
      const next = found === undefined ? initial : value + delta;
      try {
        await this._put(key, { value: next }, found?.cas, 'increment');
        return next;
      } catch (e) {
        if (statusOf(e) !== 409) {
          throw this._map(e, 'increment', key);
        }
      }
    }
    throw new DocumentConflictError({
      ...this._params('increment', key),
      tries: MAX_COUNTER_TRIES,
    });
  }

  /** The conditions Mango answers as the base does; the base checks the rest on a scan. */
  protected override splitWhere(where: readonly DocumentWhere[]): DocumentSplit {
    return couchdbMango.split(where);
  }

  /**
   * Never: Mango sorts strings by ICU collation (`'a' < 'B'`), not by UTF-16 code unit, leaves out
   * the documents that lack a sort field, and needs an index of every sort; the base sorts a scan.
   */
  protected override canOrder(orderBy: readonly DocumentOrder[]): boolean {
    return orderBy.length === 0;
  }

  /** Mango has no groups (only map/reduce views): the base groups a scan. */
  protected override canGroup(): boolean {
    return false;
  }

  /**
   * The documents of the native conditions, page by page.
   * @yields {DocumentRecord} Each document that matches them.
   */
  protected override async *scan(native: readonly DocumentWhere[]): AsyncIterable<DocumentRecord> {
    for await (const page of this._pages('scan', couchdbMango.selector(this.name, native))) {
      for (const doc of page) {
        yield toRecord(doc);
      }
    }
  }

  /**
   * The documents of a query without an order, in the order of the index Mango takes (the
   * collection, then the id without another one): a total order, so pages never overlap or skip.
   */
  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    if (query.limit === 0) {
      return [];
    }
    const fields =
      query.select === undefined
        ? undefined
        : [
            '_id',
            '_rev',
            'k',
            ...documentMatcher.selectPaths(query.select).map((p) => `${BODY}.${p}`),
          ];
    const found: DocumentRecord[] = [];
    const pages = this._pages('find', couchdbMango.selector(this.name, query.where ?? []), {
      ...(fields === undefined ? {} : { fields }),
      ...(query.offset === undefined ? {} : { skip: query.offset }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
    for await (const page of pages) {
      found.push(...page.map(toRecord));
    }
    return found;
  }

  /** Counts the ids of the matching documents, page by page: Mango has no count. */
  protected async readCount(where: readonly DocumentWhere[]): Promise<number> {
    let count = 0;
    for await (const page of this._pages('count', couchdbMango.selector(this.name, where), {
      fields: ['_id'],
    })) {
      count += page.length;
    }
    return count;
  }

  /**
   * Never called: `canGroup` sends every query of groups to the base.
   * @throws {DeveloperError} `leyyo.document.couchdb.no-groups`.
   */
  protected readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    return Promise.reject(
      new DeveloperError('leyyo.document.couchdb.no-groups', 'CouchDB groups are run by the base', {
        connection: this._store.name,
        driver: this._store.tech,
        collection: this.name,
        op: 'aggregate',
        groupBy: query.groupBy,
        hint: 'canGroup sends every query of groups of CouchDB to the base, so this method is never called; an application cannot reach it.',
        fix: 'This is a bug of leyyo; report it with the stack.',
      }),
    );
  }

  /**
   * A Mango JSON index of the collection field and the index's fields, in a design document of its
   * own (`_design/leyyo_{collection}_{name}`), so building one never rebuilds another. A list index
   * makes nothing: a JSON index keeps a list as one value, never its elements. Conditions of a
   * partial index are left out: CouchDB uses a partial index only for a query that names it
   * (`use_index`), so the index covers every document of the collection.
   */
  protected async writeIndex(index: DocumentIndex): Promise<void> {
    if (index.isList === true) {
      return;
    }
    await this._index(
      'ensureIndex',
      ['c', ...index.fields.map((f) => `${BODY}.${f}`)],
      `leyyo_${this.name}_${index.name}`,
    );
  }

  /**
   * Creates a Mango index unless it exists (`POST /{db}/_index`). Another pod that writes the same
   * design document at the same moment makes it answer 409 or 500; it tries again after a wait, and
   * then finds the index made.
   */
  private async _index(op: string, fields: readonly string[], ddoc: string): Promise<void> {
    const request = {
      method: 'post' as const,
      path: '_index',
      body: { index: { fields }, name: ddoc, ddoc, type: 'json' },
    };
    for (let attempt = 0; ; attempt++) {
      try {
        await this._raw(op, request, undefined, true);
        return;
      } catch (e) {
        const status = statusOf(e);
        const wait = INDEX_WAITS_MS[attempt];
        if ((status !== 409 && status !== 500) || wait === undefined) {
          throw this._map(e, op);
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /**
   * The pages of a Mango query: the first with `skip`, the next ones from the bookmark of the
   * last, until a page comes short or `limit` documents came.
   * @yields {CouchDoc[]} The documents of each page.
   */
  private async *_pages(
    op: string,
    selector: MangoSelector,
    options: { fields?: readonly string[]; skip?: number; limit?: number } = {},
  ): AsyncIterable<CouchDoc[]> {
    let left = options.limit ?? Number.POSITIVE_INFINITY;
    let bookmark: string | undefined;
    while (left > 0) {
      const size = Math.min(left, PAGE);
      const answer = await this._call<{ docs?: CouchDoc[]; bookmark?: string }>(op, {
        method: 'post',
        path: '_find',
        body: {
          selector,
          limit: size,
          ...(options.fields === undefined ? {} : { fields: options.fields }),
          ...(bookmark === undefined
            ? options.skip === undefined
              ? {}
              : { skip: options.skip }
            : { bookmark }),
        },
      });
      const docs = answer.docs ?? [];
      yield docs;
      left -= docs.length;
      if (docs.length < size || answer.bookmark === undefined) {
        return;
      }
      bookmark = answer.bookmark;
    }
  }

  /** The revision of a key's document (`HEAD`, its ETag), or `undefined` when there is none. */
  private async _revOf(key: string, op: string): Promise<string | undefined> {
    try {
      const headers = await this._raw<Record<string, string>>(
        op,
        { method: 'head', path: this._path(key) },
        key,
      );
      const etag = headers['etag'];
      return etag === undefined ? undefined : etag.replace(/^W\/|"/g, '');
    } catch (e) {
      if (statusOf(e) === 404) {
        return undefined;
      }
      throw this._map(e, op, key);
    }
  }

  /** Writes the whole document; under `rev` when given, else as a new one. Errors come raw. */
  private async _put(
    key: string,
    value: DocumentValue,
    rev: string | undefined,
    op: string,
  ): Promise<string | undefined> {
    const written = await this._raw<{ rev?: string }>(
      op,
      { method: 'put', path: this._path(key), body: this.docOf(key, value, rev) },
      key,
      true,
    );
    return written.rev;
  }

  /**
   * Writes the whole document under the revision the caller holds.
   * @throws {DocumentMissingError} When there is no document.
   * @throws {DocumentChangedError} When its revision is another.
   */
  private async _putAt(
    key: string,
    value: DocumentValue,
    cas: string,
    op: string,
  ): Promise<string | undefined> {
    try {
      return await this._put(key, value, cas, op);
    } catch (e) {
      throw await this._guardFailed(e, key, op);
    }
  }

  /**
   * Removes the document under the revision the caller holds.
   * @throws {DocumentMissingError} When there is no document.
   * @throws {DocumentChangedError} When its revision is another.
   */
  private async _removeAt(key: string, cas: string): Promise<void> {
    try {
      await this._raw(
        'remove',
        { method: 'delete', path: this._path(key), qs: { rev: cas } },
        key,
        true,
      );
    } catch (e) {
      throw await this._guardFailed(e, key, 'remove');
    }
  }

  /**
   * Why a write under the caller's revision failed: CouchDB answers 409 for another revision (and
   * for a document that is not there), 400 for a text that is no revision, 404 when the document
   * was removed; the document is read to tell missing from changed.
   */
  private async _guardFailed(e: unknown, key: string, op: string): Promise<unknown> {
    const status = statusOf(e);
    if (status !== 409 && status !== 400 && status !== 404) {
      return this._map(e, op, key);
    }
    return (await this._revOf(key, op)) === undefined
      ? new DocumentMissingError(this._params(op, key))
      : new DocumentChangedError(this._params(op, key));
  }

  /**
   * Runs a write that reads the revision itself, again when another write got in between (409),
   * up to 10 times.
   * @throws {DocumentConflictError} When other writes got in the way every time.
   */
  private async _retried<T>(op: string, key: string, write: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await write();
      } catch (e) {
        if (statusOf(e) !== 409 || attempt >= MAX_TRIES) {
          throw this._map(e, op, key);
        }
      }
    }
  }

  /** The path of a key's document below the database. */
  private _path(key: string): string {
    return encodeURIComponent(this.idOf(key));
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

  /** The error of the document base for an error of a call. */
  private _map(e: unknown, op: string, key?: string): unknown {
    return mapError(e, this._params(op, key));
  }

  /** Sends a request to the store's database; its errors come raw (but a timeout). */
  private _raw<T>(op: string, request: CouchdbRequest, key?: string, isWrite = false): Promise<T> {
    return this._store.send<T>(
      op,
      { ...request, db: this._store.database },
      this._params(op, key),
      isWrite,
    );
  }

  /** Sends a request to the store's database; its errors mapped. */
  private async _call<T>(op: string, request: CouchdbRequest): Promise<T> {
    try {
      return await this._raw<T>(op, request);
    } catch (e) {
      throw this._map(e, op);
    }
  }
}

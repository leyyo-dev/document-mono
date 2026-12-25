import { backgroundWork, BaseError, DeveloperError, transportPolicy } from '@leyyo/core';
import {
  BufferedTransaction,
  type BufferedWrite,
  DocumentAuthenticationError,
  DocumentChangedError,
  DocumentCollection,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  type DocumentSettings,
  DocumentBase,
  DocumentQuotaError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documentMatcher,
  queryCheck,
  type DocumentCapabilities,
  type DocumentCondition,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentIndex,
  type DocumentOrder,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentSplit,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
  documentPatcher,
  type DocumentOpened,
} from '@leyyo/document';
import type {
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  FieldPath,
  Firestore,
  Query,
  Settings,
  Timestamp,
  Transaction,
  WhereFilterOp,
} from '@google-cloud/firestore';
import { gcpCredentials } from '@leyyo/cloud-gcp';
import {
  DOCUMENT_FIRESTORE_DEFAULT_PING_TIMEOUT_MS,
  DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentFirestoreConfig,
  type DocumentFirestoreOptions,
} from './config/firestore.config.ts';
import { firestoreSdk } from './firestore-sdk.ts';

// Both SDK packages are CommonJS: Node loads them only through their default export, never by
// named imports (the source passes under Vitest, the build would fail at its first import). They
// are loaded when a store opens (`firestoreSdk`), so importing the driver loads none.

/**
 * The setup of `DocumentFirestore`: `.configure(...)`, `.native(...)` with the SDK's settings (credentials, ...), `.attach()`.
 */
export class DocumentFirestoreSetup extends DocumentSetup<
  DocumentFirestore,
  DocumentFirestoreOptions,
  DocumentFirestoreOptions,
  Settings
> {}

/** A Firestore filter: the field, the operator and the value. */
type Filter = readonly [FieldPath, WhereFilterOp, unknown];

// The filters after whose fields Firestore sorts a query when its order does not name them.
const INEQUALITIES: ReadonlySet<WhereFilterOp> = new Set(['<', '<=', '>', '>=', '!=', 'not-in']);

// The most values Firestore takes in `in` and `array-contains-any`, and in `not-in`.
const MAX_IN = 30;
const MAX_NOT_IN = 10;
/**
 * The greatest code point: every string starting with `p` sorts below `p` followed by it, unless
 * that string goes on with this code point itself (a noncharacter).
 * @see Unicode
 */
const LAST = String.fromCodePoint(0x10ffff);
// Tries of a write guarded by the update time it read, when the caller gave no CAS.
const MAX_TRIES = 5;

/**
 * The errors of each gRPC status; only UNAVAILABLE marks an optional store down. A busy store
 * (RESOURCE_EXHAUSTED), a slow call (DEADLINE_EXCEEDED), a transaction aborted for contention
 * (ABORTED) and refused credentials (UNAUTHENTICATED) leave it up.
 */
const byStatusOf = (
  grpcStatus: ReturnType<typeof firestoreSdk.get>['GrpcStatus'],
): ReadonlyMap<number, typeof BaseError> =>
  new Map<number, typeof BaseError>([
    [grpcStatus.UNAVAILABLE, DocumentUnavailableError],
    [grpcStatus.RESOURCE_EXHAUSTED, DocumentQuotaError],
    [grpcStatus.DEADLINE_EXCEEDED, DocumentTimeoutError],
    [grpcStatus.ABORTED, DocumentConflictError],
    [grpcStatus.UNAUTHENTICATED, DocumentAuthenticationError],
  ]);

/** The gRPC status of an SDK error, or `undefined`. */
function statusOf(e: unknown): number | undefined {
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'number' ? code : undefined;
}

/**
 * The call, or `DocumentTimeoutError` with `params` once `timeoutMs` passed; `0` waits as long as
 * the call does. The client gives a call no time limit of its own besides its deadlines and
 * retries; the call left behind settles on its own.
 */
async function bounded<T>(
  call: Promise<T>,
  timeoutMs: number,
  params: Record<string, unknown>,
): Promise<T> {
  if (timeoutMs === 0) {
    return call;
  }
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new DocumentTimeoutError({ ...params, timeoutMs }));
    }, timeoutMs);
  });
  call.catch(() => undefined);
  try {
    return await Promise.race([call, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turns an SDK error into the error of the document base; unknown ones stay as they are, and so
 * does every error while the SDK is not loaded (none of its errors exists then).
 */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  const sdk = firestoreSdk.loaded;
  if (e instanceof BaseError || sdk === undefined) {
    return e;
  }
  const status = statusOf(e);
  if (status === sdk.GrpcStatus.ALREADY_EXISTS) {
    return new DocumentExistsError(params);
  }
  const cls = status === undefined ? undefined : byStatusOf(sdk.GrpcStatus).get(status);
  if (cls !== undefined) {
    return cls.from(e, params);
  }
  return e;
}

/**
 * The document id of a key: Firestore takes no `/`, no `.` or `..` and no `__x__`, so `%` and
 * `/` are escaped always, and the first character of the other two cases too. Reversible.
 */
function idOf(key: string): string {
  const id = key.replaceAll('%', '%25').replaceAll('/', '%2F');
  if (id === '.' || id === '..') {
    return id.replaceAll('.', '%2E');
  }
  return /^__.*__$/.test(id) ? `%5F${id.slice(1)}` : id;
}

/** The key of a document id. */
function keyOf(id: string): string {
  return id.replace(/%(25|2F|2E|5F)/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** The CAS of an update time: `seconds.nanoseconds`. */
function casOf(time: Timestamp): string {
  return `${String(time.seconds)}.${String(time.nanoseconds).padStart(9, '0')}`;
}

/** The update time of a CAS; one that is not a CAS gives a time no document has. */
function timeOf(cas: string): Timestamp {
  const match = /^(\d+)\.(\d{9})$/.exec(cas);
  const { Timestamp } = firestoreSdk.get();
  return match === null ? new Timestamp(0, 0) : new Timestamp(Number(match[1]), Number(match[2]));
}

/** A snapshot as a record, or `undefined` when there is no document. */
function toRecord(snap: DocumentSnapshot): DocumentRecord | undefined {
  if (!snap.exists) {
    return undefined;
  }
  return {
    key: keyOf(snap.id),
    value: snap.data() as DocumentValue,
    ...(snap.updateTime === undefined ? {} : { cas: casOf(snap.updateTime) }),
  };
}

/**
 * A document store on Cloud Firestore (Native mode):
 * `DocumentFirestore.create().configure(DOCUMENT_FIRESTORE_CONFIG).attach()` reads
 * `DOCUMENT_FIRESTORE_*`, `.configure({ projectId })` takes the options. A collection is a root collection, a key a document id
 * (escaped where Firestore forbids it), the CAS the update time. Conditions Firestore answers run
 * there; the rest (substrings, patterns, `any`, object keys, ...) runs on the scan path of the base.
 */
export class DocumentFirestore extends DocumentBase<Firestore, DocumentFirestoreOptions> {
  private readonly _library: Settings;
  private _db: Firestore | undefined;
  private _settings: Settings = {};
  private _isEmulator = false;

  /** The setup of a Firestore store. */
  static create(name?: string): DocumentFirestoreSetup {
    return new DocumentFirestoreSetup(
      name,
      (settings, n, library) => new DocumentFirestore(n, settings, library),
      DocumentFirestoreConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentFirestoreOptions, DocumentFirestoreOptions>,
    library: Settings | undefined,
  ) {
    super('firestore', name, settings, library);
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
  protected override toOptions(values: DocumentFirestoreOptions): DocumentFirestoreOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): the emulator
   * (`emulatorHost`, or `host` with `ssl: false` of `.native(...)`) speaks plain text, so it goes on
   * loopback only, unless the store has an exception (`insecure`). Google's own endpoint is TLS.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: DocumentFirestoreOptions): void {
    const host =
      options.emulatorHost ??
      (this._library.ssl === false && typeof this._library.host === 'string'
        ? this._library.host
        : undefined);
    if (host === undefined || host.trim() === '') {
      return;
    }
    transportPolicy.check({
      kind: 'firestore',
      name: this.name,
      address: host,
      tls: 'none',
      // The emulator takes no credentials; the client sends none to it.
      hasCredentials: false,
      insecure: options.insecure,
      setting:
        'DOCUMENT_FIRESTORE_EMULATOR_HOST (FIRESTORE_EMULATOR_HOST) on loopback, or DOCUMENT_FIRESTORE_INSECURE_REASON',
    });
  }

  /**
   * The SDK's client.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get native(): Firestore {
    if (this._db === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The Firestore client of the store "${this.name}" exists once the store is connected`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A store opens at bootstrap when it is eager, else on its first call; before that, and after close, native has nothing to give.',
          fix: `Await connect() of the "${this.name}" store before reading native, read it after a call, check isConnected first, or open it at start with .configure({ ..., eager: true }) (DOCUMENT_EAGER=true).`,
        },
      );
    }
    return this._db;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._db !== undefined;
  }

  /** The settings the client was made with; the Admin API takes them too. */
  get settings(): Settings {
    return this._settings;
  }

  /** Whether the store runs on the emulator; it needs no indexes. */
  get isEmulator(): boolean {
    return this._isEmulator;
  }

  /** What the store answers itself; the rest runs on the scan path of the base. */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: true, hasDateType: false };
  }

  /**
   * Creates the client and reads one document, so a store that cannot be reached fails here. The
   * credentials of `.native(...)` win; else, when the options name a source, the `authClient` of
   * `@leyyo/cloud-gcp`; else Application Default Credentials. The emulator takes none.
   * @throws {ConfigLoadError} when the config of the store is wrong.
   * @throws {DeveloperError} `leyyo.cloud.gcp.invalid-credentials` for a credentials JSON that is
   * not an object.
   */
  protected async open(): Promise<DocumentOpened | undefined> {
    if (this._db !== undefined) {
      return undefined;
    }
    const options = this.resolved();
    const { projectId, databaseId, emulatorHost } = options;
    const hasNativeAuth = ['authClient', 'credentials', 'keyFilename'].some(
      (key) => this._library[key] !== undefined,
    );
    const authClient =
      emulatorHost === undefined && !hasNativeAuth && gcpCredentials.hasSource(options)
        ? await gcpCredentials.authOf(options)
        : undefined;
    const resolved: Settings = {
      ignoreUndefinedProperties: true,
      ...this._library,
      ...(authClient === undefined ? {} : { authClient }),
      ...(projectId === undefined ? {} : { projectId }),
      ...(databaseId === undefined ? {} : { databaseId }),
      ...(emulatorHost === undefined ? {} : { host: emulatorHost, ssl: false }),
    };
    // Loaded on the first open: importing the driver loads no SDK.
    const { Firestore } = await firestoreSdk.load();
    const db = new Firestore(resolved);
    try {
      await this._timed(db.doc('leyyo_ping/ping').get(), 'connect');
    } catch (e) {
      // Not awaited: terminate waits for the read that ran out of time, which may never answer.
      // Deferred work of `@leyyo/core`: the stop waits for it at most a hook's time, so the
      // client's channels are released before the process ends; a failure is only noise here.
      backgroundWork.defer(db.terminate().catch(() => undefined));
      const params = { connection: this.name, driver: this.tech, op: 'connect' };
      // Refused credentials or a refused grant are no store that cannot be reached: the store
      // answered, and trying again never helps.
      const status = statusOf(e);
      if (
        status === firestoreSdk.get().GrpcStatus.UNAUTHENTICATED ||
        status === firestoreSdk.get().GrpcStatus.PERMISSION_DENIED
      ) {
        throw DocumentAuthenticationError.from(e, params);
      }
      throw DocumentUnavailableError.from(e, params);
    }
    return {
      keep: () => {
        this._isEmulator = emulatorHost !== undefined;
        this._settings = resolved;
        this._db = db;
      },
      close: () => db.terminate(),
    };
  }

  /** Closes the connection. */
  protected async shut(): Promise<void> {
    const db = this._db;
    this._db = undefined;
    await db?.terminate();
  }

  /**
   * The error of the document base for an error of the library, as the calls of the store map it;
   * one it does not know stays as it is. Only `DocumentUnavailableError` marks an optional store
   * down.
   */
  mapError(e: unknown, op: string): unknown {
    return mapError(e, { connection: this.name, driver: this.tech, op });
  }

  /**
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  collection(name: string): FirestoreCollection {
    return new FirestoreCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this._timed(this.native.doc('leyyo_ping/ping').get(), 'ping');
    } catch (e) {
      throw mapError(e, { connection: this.name, driver: this.tech, op: 'ping' });
    }
  }

  /**
   * The longest wait for one call of a collection, from `requestTimeoutMs`
   * (`DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS` when missing); `0` for none.
   */
  get requestTimeoutMs(): number {
    return this.resolved().requestTimeoutMs ?? DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS;
  }

  /** The read, or `DocumentTimeoutError` once `pingTimeoutMs` passed. */
  private async _timed<T>(read: Promise<T>, op: string): Promise<T> {
    const timeoutMs = this.resolved().pingTimeoutMs ?? DOCUMENT_FIRESTORE_DEFAULT_PING_TIMEOUT_MS;
    return bounded(read, timeoutMs, { connection: this.name, driver: this.tech, op });
  }

  /**
   * A Firestore transaction takes every read before the first write, so the work runs on a
   * `BufferedTransaction`; its writes are applied when the work returns, after the keys to insert
   * are checked. Firestore checks that what was read did not change, and runs the work again on
   * contention.
   */
  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    let inserts: readonly BufferedWrite[] = [];
    try {
      return await this.native.runTransaction(async (t) => {
        const tx = new BufferedTransaction(async (c, k) => toRecord(await t.get(this._ref(c, k))));
        const result = await work(tx);
        const writes = tx.writes;
        inserts = writes.filter((w) => w.op === 'insert');
        for (const write of inserts) {
          if ((await t.get(this._ref(write.collection, write.key))).exists) {
            throw new DocumentExistsError({ key: write.key, collection: write.collection.name });
          }
        }
        for (const write of writes) {
          this._write(t, write.op, this._ref(write.collection, write.key), write.value ?? {});
        }
        return result;
      });
    } catch (e) {
      // Another caller took a key after the check: with one insert its own, else one of these.
      const isTaken = statusOf(e) === firestoreSdk.get().GrpcStatus.ALREADY_EXISTS;
      throw mapError(e, {
        connection: this.name,
        driver: this.tech,
        op: 'transaction',
        ...(isTaken
          ? {
              collection: [...new Set(inserts.map((w) => w.collection.name))].join(', '),
              key: inserts.map((w) => w.key).join(', '),
            }
          : {}),
      });
    }
  }

  private _ref(collection: DocumentCollection, key: string): DocumentReference {
    return (collection as FirestoreCollection).native.doc(idOf(key));
  }

  private _write(
    t: Transaction,
    op: 'insert' | 'replace' | 'remove',
    ref: DocumentReference,
    value: DocumentValue,
  ): void {
    if (op === 'insert') {
      t.create(ref, value);
    } else if (op === 'replace') {
      t.set(ref, value);
    } else {
      t.delete(ref);
    }
  }
}

/** A collection of `DocumentFirestore`: a root collection of the database. */
export class FirestoreCollection extends DocumentCollection<CollectionReference> {
  private readonly _store: DocumentFirestore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  constructor(store: DocumentFirestore, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The collection of the library. */
  get native(): CollectionReference {
    return this._store.native.collection(this.name);
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    return this._call('get', key, async () => toRecord(await this._ref(key).get()));
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return this._call('getMany', undefined, async () =>
      (await this._store.native.getAll(...keys.map((k) => this._ref(k)))).map(toRecord),
    );
  }

  protected async checkExists(key: string): Promise<boolean> {
    return this._call('exists', key, async () => (await this._ref(key).get()).exists);
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._call(
      'insert',
      key,
      async () => casOf((await this._ref(key).create(value)).writeTime),
      true,
    );
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._rewrite('replace', key, options, () => value);
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._call(
      'upsert',
      key,
      async () => casOf((await this._ref(key).set(value)).writeTime),
      true,
    );
  }

  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._rewrite('patch', key, options, (current) => documentPatcher.apply(current, patch));
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    const precondition =
      options.cas === undefined ? { exists: true } : { lastUpdateTime: timeOf(options.cas) };
    try {
      await this._bounded('remove', key, this._ref(key).delete(precondition), true);
    } catch (e) {
      const status = statusOf(e);
      if (
        status === firestoreSdk.get().GrpcStatus.NOT_FOUND ||
        status === firestoreSdk.get().GrpcStatus.FAILED_PRECONDITION
      ) {
        await this._failed(key);
      }
      throw mapError(e, this._params('remove', key));
    }
  }

  /** A counter is a document `{ value }`, changed in a transaction, so it is atomic. */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    const ref = this._ref(key);
    return this._call(
      'increment',
      key,
      () =>
        this._store.native.runTransaction(async (t) => {
          const snap = await t.get(ref);
          if (!snap.exists) {
            t.create(ref, { value: initial });
            return initial;
          }
          const current: unknown = snap.get('value');
          if (typeof current !== 'number') {
            throw new DocumentStoreError({
              connection: this._store.name,
              driver: this._store.tech,
              collection: this.name,
              op: 'increment',
              key,
            });
          }
          t.update(ref, { value: current + delta });
          return current + delta;
        }),
      true,
    );
  }

  /**
   * The conditions Firestore answers exactly, within its limits: equality, ranges of one type,
   * `!=` and `not-in` (which skip null and missing fields, as the base does), `in`, arrays by
   * `array-contains(-any)`, `starts` as a range. The rest (`any`, `or`, ...) goes to the scan of the base; a list
   * condition of several values keeps its first value native.
   */
  protected override splitWhere(where: readonly DocumentWhere[]): DocumentSplit {
    const native: DocumentWhere[] = [];
    const rest: DocumentWhere[] = [];
    // Firestore allows one `in` or `array-contains-any`, one `array-contains(-any)` and one
    // `not-in`, which takes no `!=`, `in` or `array-contains-any` beside it.
    let hasDisjunction = false;
    let hasArray = false;
    let hasNotIn = false;
    let hasNotEq = false;
    for (const part of where) {
      // An `or` runs on the scan; Firestore's own OR does not mix with its other limits.
      if ('any' in part || 'or' in part) {
        rest.push(part);
        continue;
      }
      const count = part.values?.length ?? 0;
      switch (part.op) {
        case 'in':
          if (count <= MAX_IN && !hasDisjunction && !hasNotIn) {
            hasDisjunction = true;
            native.push(part);
            continue;
          }
          break;
        case 'intersects':
          if (count <= MAX_IN && !hasDisjunction && !hasArray && !hasNotIn) {
            hasDisjunction = true;
            hasArray = true;
            native.push(part);
            continue;
          }
          break;
        case 'includes':
          if (!hasArray) {
            hasArray = true;
            native.push(part);
            // Firestore checks one value; the base checks them all.
            if (count > 1) {
              rest.push(part);
            }
            continue;
          }
          break;
        case 'not-in':
          if (count <= MAX_NOT_IN && !hasNotIn && !hasNotEq && !hasDisjunction) {
            hasNotIn = true;
            native.push(part);
            continue;
          }
          break;
        case 'not-eq':
        case 'not-null':
          if (!hasNotIn) {
            hasNotEq = true;
            native.push(part);
            continue;
          }
          break;
        case 'eq':
        case 'null':
        case 'true':
        case 'false':
        case 'empty-array':
        case 'gt':
        case 'gte':
        case 'lt':
        case 'lte':
        case 'between':
        case 'starts':
          native.push(part);
          continue;
        // Firestore has nothing for these; the base checks them.
        case 'undefined':
        case 'not-undefined':
        case 'not-empty-array':
        case 'not-between':
        case 'not-starts':
        case 'ends':
        case 'not-ends':
        case 'contains':
        case 'not-contains':
        case 'matches':
        case 'not-matches':
        case 'not-includes':
        case 'not-intersects':
        case 'exists':
        case 'not-exists':
          break;
      }
      rest.push(part);
    }
    return { native, rest };
  }

  /**
   * Firestore leaves out documents without the field it sorts by, so it sorts only by paths a
   * native condition has (which leaves them out too).
   */
  protected override canOrder(
    orderBy: readonly DocumentOrder[],
    native: readonly DocumentWhere[],
  ): boolean {
    const paths = new Set(native.flatMap((w) => ('any' in w || 'or' in w ? [] : [w.path])));
    return orderBy.every((o) => paths.has(o.path));
  }

  /**
   * A place is a cursor of the order the query is written with (`startAfter` of the order values
   * and the document id), unless that order holds a field the place does not: the field of an
   * inequality filter that the `orderBy` does not name comes between the order values and the id.
   * Then the base reads in that order past the place.
   */
  protected override canSeek(query: DocumentQuery): boolean {
    return this._unordered(query.where ?? [], query.orderBy ?? []).length === 0;
  }

  /** The document ids, by their UTF-8 bytes, in the direction of the last order field. */
  protected override compareKeys(a: string, b: string, orderBy: readonly DocumentOrder[]): number {
    const order = Buffer.compare(Buffer.from(idOf(a)), Buffer.from(idOf(b)));
    return documentMatcher.keyDirection(orderBy) === 'asc' ? order : -order;
  }

  /**
   * Firestore groups only the whole collection, with `count` of documents and `avg`; its `sum`
   * gives 0 where the base gives null.
   */
  protected override canGroup(query: DocumentGroupQuery): boolean {
    return (
      query.groupBy.length === 0 &&
      (query.having ?? []).length === 0 &&
      query.values.every((v) => (v.fn === 'count' && v.path === undefined) || v.fn === 'avg')
    );
  }

  /**
   * The documents of the native conditions, streamed.
   * @yields {DocumentRecord} Each document that matches them.
   */
  protected override async *scan(native: readonly DocumentWhere[]): AsyncIterable<DocumentRecord> {
    for await (const snap of this._query(native).stream()) {
      const record = toRecord(snap as unknown as DocumentSnapshot);
      if (record !== undefined) {
        yield record;
      }
    }
  }

  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    // Firestore reads a limit of 0 as no limit.
    if (query.limit === 0) {
      return [];
    }
    let q = this._query(query.where ?? []);
    const orderBy = query.orderBy ?? [];
    for (const o of orderBy) {
      q = q.orderBy(this._path(o.path), o.direction);
    }
    // The order Firestore's Standard edition adds by itself, written out, since the Enterprise
    // edition adds none: the fields of the inequality filters the order does not name, then the
    // document id, all in the direction of the last field. So pages never overlap or skip a
    // document on either edition, the ties come as before, and the index that serves the order
    // is the same one.
    const last = orderBy.at(-1);
    if (last !== undefined) {
      for (const path of this._unordered(query.where ?? [], orderBy)) {
        q = q.orderBy(this._path(path), last.direction);
      }
      q = q.orderBy(firestoreSdk.get().FieldPath.documentId(), last.direction);
    }
    // A keyset page: a cursor of the order values and the document id, the order written above.
    const { after } = query;
    if (after !== undefined) {
      const missing = after.values.findIndex((v) => v === undefined);
      if (missing === -1) {
        q = q.startAfter(...after.values, this._ref(after.key));
      } else if (orderBy[missing]?.direction === 'asc') {
        // A missing field is before every value Firestore sorts, `null` first among them: the
        // documents at the place so far all come after it.
        q = q.startAt(...after.values.slice(0, missing), null);
      } else if (missing === 0) {
        // Descending, a missing field is the last place: nothing comes after it.
        return [];
      } else {
        q = q.startAfter(...after.values.slice(0, missing));
      }
    }
    if (query.offset !== undefined) {
      q = q.offset(query.offset);
    }
    if (query.limit !== undefined) {
      q = q.limit(query.limit);
    }
    if (query.select !== undefined) {
      q = q.select(...documentMatcher.selectPaths(query.select).map((p) => this._path(p)));
    }
    const found = await this._call('query', undefined, () => q.get());
    return found.docs.flatMap((d) => {
      const record = toRecord(d);
      return record === undefined ? [] : [record];
    });
  }

  protected async readCount(where: readonly DocumentWhere[]): Promise<number> {
    const found = await this._call('count', undefined, () => this._query(where).count().get());
    return found.data().count;
  }

  /** One group of the whole collection; HAVING is left to the base (`canGroup`). */
  protected async readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    const fields = Object.fromEntries(
      query.values.map((v, i) => [
        `a${String(i)}`,
        v.path === undefined
          ? firestoreSdk.get().AggregateField.count()
          : firestoreSdk.get().AggregateField.average(this._path(v.path)),
      ]),
    );
    const found = await this._call('group', undefined, () =>
      this._query(query.where ?? [])
        .aggregate(fields)
        .get(),
    );
    const data = found.data() as Record<string, number | null>;
    const group = {
      keys: [],
      values: Object.fromEntries(query.values.map((v, i) => [v.as, data[`a${String(i)}`] ?? null])),
    };
    const isShown = (query.offset ?? 0) === 0 && query.limit !== 0;
    return { groups: isShown ? [group] : [], total: 1 };
  }

  /**
   * Creates a composite index of the fields, ascending, through the Firestore Admin API; one
   * field, also the elements of a list (`isList`, for `array-contains-any`), is indexed by
   * Firestore on its own and the emulator needs none. Firestore has no
   * partial indexes, so `where` is left out. Index builds go on after this returns.
   */
  protected async writeIndex(index: DocumentIndex): Promise<void> {
    if (this._store.isEmulator || index.fields.length < 2) {
      return;
    }
    const { settings } = this._store;
    const { v1 } = await firestoreSdk.admin();
    const admin = new v1.FirestoreAdminClient(settings);
    try {
      const project = settings.projectId ?? (await admin.getProjectId());
      const database = this._store.native.databaseId;
      await admin.createIndex({
        parent: `projects/${project}/databases/${database}/collectionGroups/${this.name}`,
        index: {
          queryScope: 'COLLECTION',
          fields: index.fields.map((f) => ({ fieldPath: f, order: 'ASCENDING' })),
        },
      });
    } catch (e) {
      if (statusOf(e) !== firestoreSdk.get().GrpcStatus.ALREADY_EXISTS) {
        throw mapError(e, {
          connection: this._store.name,
          driver: this._store.tech,
          collection: this.name,
          op: 'ensureIndex',
        });
      }
    } finally {
      await admin.close();
    }
  }

  /**
   * Writes the body made from the current one under the update time it read: every top-level
   * field set, the ones it lost deleted. When the document changed meanwhile, it reads again,
   * unless the caller gave a CAS.
   */
  private async _rewrite(
    op: string,
    key: string,
    options: DocumentWriteOptions,
    next: (current: DocumentValue) => DocumentValue,
  ): Promise<string | undefined> {
    const ref = this._ref(key);
    for (let attempt = 1; ; attempt++) {
      const snap = await this._call(op, key, () => ref.get());
      if (!snap.exists || snap.updateTime === undefined) {
        throw new DocumentMissingError({ key, collection: this.name });
      }
      const cas = casOf(snap.updateTime);
      if (options.cas !== undefined && options.cas !== cas) {
        throw new DocumentChangedError({ key, collection: this.name });
      }
      const current = snap.data() as DocumentValue;
      const value = next(current);
      const fields: unknown[] = [
        ...Object.entries(value).flatMap(([k, v]) => [new (firestoreSdk.get().FieldPath)(k), v]),
        ...Object.keys(current)
          .filter((k) => !Object.hasOwn(value, k))
          .flatMap((k) => [
            new (firestoreSdk.get().FieldPath)(k),
            firestoreSdk.get().FieldValue.delete(),
          ]),
      ];
      const [first, firstValue, ...more] = fields;
      if (!(first instanceof firestoreSdk.get().FieldPath)) {
        // Nothing before, nothing after: the document stays as it is.
        return cas;
      }
      try {
        const written = await this._bounded(
          op,
          key,
          ref.update(first, firstValue, ...more, { lastUpdateTime: snap.updateTime }),
          true,
        );
        return casOf(written.writeTime);
      } catch (e) {
        const status = statusOf(e);
        const isChanged =
          status === firestoreSdk.get().GrpcStatus.FAILED_PRECONDITION ||
          status === firestoreSdk.get().GrpcStatus.NOT_FOUND;
        if (!isChanged) {
          throw mapError(e, this._params(op, key));
        }
        if (options.cas !== undefined || attempt >= MAX_TRIES) {
          await this._failed(key);
        }
      }
    }
  }

  /**
   * Why a guarded write failed.
   * @throws {DocumentChangedError} When the document exists.
   * @throws {DocumentMissingError} When it does not.
   */
  private async _failed(key: string): Promise<never> {
    if (await this.checkExists(key)) {
      throw new DocumentChangedError({ key, collection: this.name });
    }
    throw new DocumentMissingError({ key, collection: this.name });
  }

  /** The query of the native conditions. */
  private _query(where: readonly DocumentWhere[]): Query {
    let q: Query = this.native;
    for (const [field, op, value] of where.flatMap((w) =>
      'any' in w || 'or' in w ? [] : this._filters(w),
    )) {
      q = q.where(field, op, value);
    }
    return q;
  }

  /**
   * The paths of the inequality filters that the order does not name, sorted as Firestore sorts
   * the fields it adds to an order (by their segments).
   */
  private _unordered(where: readonly DocumentWhere[], orderBy: readonly DocumentOrder[]): string[] {
    const named = new Set(orderBy.map((o) => o.path));
    const paths = new Set(
      where.flatMap((w) =>
        'any' in w || 'or' in w || named.has(w.path)
          ? []
          : this._filters(w).some(([, op]) => INEQUALITIES.has(op))
            ? [w.path]
            : [],
      ),
    );
    return [...paths].sort((a, b) => {
      const [x, y] = [a.split('.'), b.split('.')];
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const [p, r] = [x[i] ?? '', y[i] ?? ''];
        if (p !== r) {
          return p < r ? -1 : 1;
        }
      }
      return x.length - y.length;
    });
  }

  /** The Firestore filters of a native condition (see `splitWhere`). */
  private _filters(condition: DocumentCondition): Filter[] {
    const field = this._path(condition.path);
    const values = condition.values ?? [];
    const [first, second] = values;
    switch (condition.op) {
      case 'eq':
        return [[field, '==', first]];
      case 'null':
        return [[field, '==', null]];
      case 'true':
      case 'false':
        return [[field, '==', condition.op === 'true']];
      case 'empty-array':
        return [[field, '==', []]];
      case 'not-eq':
        return [[field, '!=', first]];
      case 'not-null':
        return [[field, '!=', null]];
      case 'gt':
        return [[field, '>', first]];
      case 'gte':
        return [[field, '>=', first]];
      case 'lt':
        return [[field, '<', first]];
      case 'lte':
        return [[field, '<=', first]];
      case 'between':
        return [
          [field, '>=', first],
          [field, '<=', second],
        ];
      case 'starts':
        return [
          [field, '>=', first],
          [field, '<', `${String(first)}${LAST}`],
        ];
      case 'in':
        return [[field, 'in', values]];
      case 'not-in':
        return [[field, 'not-in', values]];
      case 'includes':
        return [[field, 'array-contains', first]];
      case 'intersects':
        return [[field, 'array-contains-any', values]];
      // `splitWhere` never makes these native.
      case 'undefined':
      case 'not-undefined':
      case 'not-empty-array':
      case 'not-between':
      case 'not-starts':
      case 'ends':
      case 'not-ends':
      case 'contains':
      case 'not-contains':
      case 'matches':
      case 'not-matches':
      case 'not-includes':
      case 'not-intersects':
      case 'exists':
      case 'not-exists':
        return [];
    }
  }

  private _path(path: string): FieldPath {
    return new (firestoreSdk.get().FieldPath)(...queryCheck.path(path));
  }

  private _ref(key: string): DocumentReference {
    return this.native.doc(idOf(key));
  }

  /**
   * Runs a call within `requestTimeoutMs` and maps its error. A write that ran out of time is
   * ambiguous: it may still happen on the server.
   */
  private async _call<T>(
    op: string,
    key: string | undefined,
    call: () => Promise<T>,
    isWrite = false,
  ): Promise<T> {
    try {
      return await this._bounded(op, key, call(), isWrite);
    } catch (e) {
      throw mapError(e, this._params(op, key));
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

  /** The call, or `DocumentTimeoutError` once `requestTimeoutMs` passed. */
  private _bounded<T>(
    op: string,
    key: string | undefined,
    call: Promise<T>,
    isWrite: boolean,
  ): Promise<T> {
    return bounded(call, this._store.requestTimeoutMs, {
      ...this._params(op, key),
      ...(isWrite ? { isAmbiguous: true } : {}),
    });
  }
}

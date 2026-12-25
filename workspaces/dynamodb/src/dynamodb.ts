import {
  BaseError,
  callDeadline,
  DeveloperError,
  networkErrors,
  transportPolicy,
} from '@leyyo/core';
import {
  BufferedTransaction,
  DocumentAuthenticationError,
  DocumentChangedError,
  DocumentCollection,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
  DocumentSetup,
  type DocumentSettings,
  DocumentBase,
  DocumentQuotaError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
  documentMatcher,
  type BufferedRead,
  type BufferedWrite,
  type DocumentCapabilities,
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
  type DocumentOpened,
} from '@leyyo/document';
import type { DynamoDBClient, DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import type {
  DynamoDBDocumentClient,
  QueryCommandInput,
  ScanCommandInput,
  ScanCommandOutput,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { awsCredentials } from '@leyyo/cloud-aws';
import { retryTool, type RetryOptions } from '@leyyo/util-retry';
import {
  DOCUMENT_DYNAMODB_DEFAULT_CALL_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_QUERY_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentDynamodbConfig,
  type DocumentDynamodbOptions,
} from './config/dynamodb.config.ts';
import { dynamodbSdk } from './dynamodb-sdk.ts';
import { BODY, DynamoExpression, MAX_IN } from './expression.ts';
import { dynamoIndexKey } from './index-key.ts';
import { dynamoIndexPlanner } from './index-planner.ts';
import { DynamoTableIndexes, INDEX_MARKER, type DynamoTableState } from './table-indexes.ts';

/**
 * The setup of `DocumentDynamodb`: `.configure(...)`, `.native(...)` with the SDK's client config (credentials, retries, ...), `.attach()`.
 */
export class DocumentDynamodbSetup extends DocumentSetup<
  DocumentDynamodb,
  DocumentDynamodbOptions,
  DocumentDynamodbOptions,
  DynamoDBClientConfig
> {}

/** An item of a collection's table. */
interface Item {
  readonly pk: string;
  readonly v: DocumentValue;
  readonly cas: string;
}

interface Connected {
  readonly raw: DynamoDBClient;
  readonly client: DynamoDBDocumentClient;
  readonly tablePrefix: string;
}

// The most items DynamoDB takes in one transaction, and in one BatchGetItem.
const MAX_TRANSACTION_ITEMS = 100;
const MAX_BATCH_GET = 100;

/**
 * The tries of the keys BatchGetItem leaves unprocessed (throttling): 50 ms doubling up to 1 s,
 * with full jitter, 8 times again at most; then the read fails with `DocumentQuotaError`.
 */
const UNPROCESSED_RETRY: RetryOptions = { times: 8, delayMs: 50, maxDelayMs: 1000 };

// A service that answers is reached (dsr.10.1): `ServiceUnavailable` and a 503 are a busy moment
// (a 429), `InternalServerError` and other 5xx the store's own failure; only a socket that cannot
// reach it takes the connection down.
const BUSY = 'ServiceUnavailable';
// Throttling: the store is busy, not down (429).
const QUOTA = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
]);
// The reasons of a cancelled transaction that are throttling.
const QUOTA_REASONS = new Set(['ProvisionedThroughputExceeded', 'ThrottlingError']);
// The reasons of a cancelled transaction that are another write getting in the way.
const CONFLICT_REASONS = new Set(['None', 'TransactionConflict', 'ConditionalCheckFailed']);

/** The commands that change documents. */
const WRITES = new Set([
  'PutItemCommand',
  'UpdateItemCommand',
  'DeleteItemCommand',
  'TransactWriteItemsCommand',
  'BatchWriteItemCommand',
]);

/** The name of an SDK error, or `undefined`. */
function nameOf(e: unknown): string | undefined {
  return e instanceof Error ? e.name : undefined;
}

/** Whether the error is a failed condition of a write. */
function isConditionFailed(e: unknown): boolean {
  return nameOf(e) === 'ConditionalCheckFailedException';
}

/**
 * Whether an SDK `TimeoutError` is a call that ran out of time on a socket that connected (the
 * request or the socket timeout). The HTTP handler gives the same name to a socket that did not
 * connect, and to a socket error of Node.js (`syscall`, `ECONNRESET`): the endpoint cannot be
 * reached then.
 */
function isCallTimeout(e: unknown): boolean {
  if (nameOf(e) !== 'TimeoutError') {
    return false;
  }
  const { syscall, message } = e as { syscall?: unknown; message: string };
  return syscall === undefined && !message.includes('did not establish a connection');
}

/** The errors of credentials the service refused, or that have no grant for the call. */
const REFUSED = new Set([
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'IncompleteSignatureException',
  'MissingAuthenticationTokenException',
  'ExpiredTokenException',
]);

/**
 * The answers of the ping's table that show a service that is reached: there is no such table, or
 * a role that may use its own tables only.
 */
const REACHED = new Set(['ResourceNotFoundException', 'AccessDeniedException']);

/** The error of a cancelled transaction whose reasons name no item of the caller. */
function cancelledError(e: unknown, params: Record<string, unknown>): unknown {
  const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
  const codes = reasons.map((r) => r.Code ?? 'None');
  if (codes.some((c) => QUOTA_REASONS.has(c))) {
    return DocumentQuotaError.from(e, params);
  }
  if (codes.every((c) => CONFLICT_REASONS.has(c))) {
    return DocumentConflictError.from(e, params);
  }
  // A validation error or a size limit of an item: the request itself is wrong.
  return e;
}

/** Turns an SDK error into the error of the document base; unknown ones stay as they are. */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  if (e instanceof BaseError) {
    return e;
  }
  const name = nameOf(e) ?? '';
  const status = (e as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
  if (QUOTA.has(name) || name === BUSY || status === 503) {
    return DocumentQuotaError.from(e, params);
  }
  if (name === 'TransactionCanceledException') {
    return cancelledError(e, params);
  }
  if (isCallTimeout(e)) {
    return DocumentTimeoutError.from(e, params);
  }
  if (REFUSED.has(name) || name === 'AccessDeniedException') {
    return DocumentAuthenticationError.from(e, params);
  }
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  if (name === 'TimeoutError' || (typeof code === 'string' && networkErrors.codes.has(code))) {
    return DocumentUnavailableError.from(e, params);
  }
  if (status !== undefined && status >= 500) {
    return DocumentStoreError.from(e, params);
  }
  return e;
}

/** A new CAS. */
function newCas(): string {
  return randomUUID();
}

/** A read of a table: a `Query` on one of its indexes, or a `Scan`. */
type ReadInput =
  | { readonly kind: 'query'; readonly input: QueryCommandInput }
  | { readonly kind: 'scan'; readonly input: ScanCommandInput };

/** An item as a record. */
function toRecord(item: Item): DocumentRecord {
  return { key: item.pk, value: item.v, cas: item.cas };
}

/**
 * A document store on Amazon DynamoDB:
 * `DocumentDynamodb.create().configure(DOCUMENT_DYNAMODB_CONFIG).attach()` reads
 * `DOCUMENT_DYNAMODB_*`, `.configure({ region })` takes the options. A collection is a table with the key as
 * its partition key (`pk`), the body in `v` and the CAS in `cas`; `collection.ensureCollection()`
 * creates it. A query whose conditions hold an equality on the first field of an index made with
 * `ensureIndex` (a global secondary index) is a `Query` on it; every other one is a scan. Both
 * filter natively, but DynamoDB never sorts or groups them, so those run on the scan path of the
 * base.
 */
export class DocumentDynamodb extends DocumentBase<
  DynamoDBDocumentClient,
  DocumentDynamodbOptions
> {
  private readonly _library: DynamoDBClientConfig;
  private _connected: Connected | undefined;
  private readonly _indexes = new DynamoTableIndexes(this, () => {
    const options = this.resolved();
    return {
      waitMs: options.indexWaitMs ?? DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS,
      refreshMs: options.indexRefreshMs ?? DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS,
      fillSegmentCount:
        options.indexFillSegmentCount ?? DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT,
    };
  });

  /** The setup of a Dynamodb store. */
  static create(name?: string): DocumentDynamodbSetup {
    return new DocumentDynamodbSetup(
      name,
      (settings, n, library) => new DocumentDynamodb(n, settings, library),
      DocumentDynamodbConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentDynamodbOptions, DocumentDynamodbOptions>,
    library: DynamoDBClientConfig | undefined,
  ) {
    super('dynamodb', name, settings, library);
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
  protected override toOptions(values: DocumentDynamodbOptions): DocumentDynamodbOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): an `endpoint`
   * (of the options or `.native(...)`) off loopback is `https://`, unless the store has an
   * exception (`insecure`). Requests are signed (SigV4), so the secret never travels; the data
   * would. Without an endpoint the SDK goes to AWS over https.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: DocumentDynamodbOptions): void {
    const own = this._library.endpoint;
    const endpoint = options.endpoint ?? (typeof own === 'string' ? own : undefined);
    if (endpoint === undefined || endpoint.trim() === '') {
      return;
    }
    transportPolicy.check({
      kind: 'dynamodb',
      name: this.name,
      address: endpoint,
      tls: /^https:/i.test(endpoint) ? 'verified' : 'none',
      hasCredentials: false,
      insecure: options.insecure,
      setting: 'DOCUMENT_DYNAMODB_ENDPOINT (https://), or DOCUMENT_DYNAMODB_INSECURE_REASON',
    });
  }

  /**
   * The SDK's document client.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get native(): DynamoDBDocumentClient {
    return this.connected.client;
  }

  /**
   * The clients and the prefix of the tables.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get connected(): Connected {
    if (this._connected === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The DynamoDB client of the store "${this.name}" exists once the store is connected`,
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

  /** The global secondary indexes of the store's tables. */
  get indexes(): DynamoTableIndexes {
    return this._indexes;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._connected !== undefined;
  }

  /** What the store answers itself; the rest runs on the scan path of the base. */
  get capabilities(): DocumentCapabilities {
    return {
      hasUniqueIndexes: false,
      hasTransactions: true,
      hasDateType: false,
      // The settle waits of new indexes overlap (`indexRefreshMs`).
      hasConcurrentIndexes: true,
    };
  }

  /**
   * Creates the client and lists one table, so a store that cannot be reached fails here. The
   * credentials of the options win over those of `.native(...)`.
   * @throws {ConfigLoadError} when the config of the store is wrong.
   * @throws {DeveloperError} `leyyo.cloud.aws.*` when the credential options don't fit together.
   */
  protected async open(signal?: AbortSignal): Promise<DocumentOpened | undefined> {
    if (this._connected !== undefined) {
      return undefined;
    }
    const options = this.resolved();
    const { region, endpoint, tablePrefix } = options;
    const credentials = awsCredentials.sdkProviderOf(options);
    // Loaded on the first open: importing the driver loads no SDK.
    const { client: sdk, lib } = await dynamodbSdk.load();
    const raw = new sdk.DynamoDBClient({
      ...this._library,
      ...this._requestHandler(),
      ...(region === undefined ? {} : { region }),
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(credentials === undefined ? {} : { credentials }),
    });
    this._bound(raw);
    const client = lib.DynamoDBDocumentClient.from(raw, {
      marshallOptions: { removeUndefinedValues: true },
    });
    try {
      // The signal of a shared first open stops the probe when the open is given up.
      await client.send(
        new lib.ScanCommand({ TableName: 'leyyo_ping', Limit: 1 }),
        signal === undefined ? undefined : { abortSignal: signal },
      );
    } catch (e) {
      if (!REACHED.has(nameOf(e) ?? '')) {
        raw.destroy();
        const params = { connection: this.name, driver: this.tech, op: 'connect' };
        // Refused credentials are no endpoint that is away: trying them again never helps.
        throw REFUSED.has(nameOf(e) ?? '')
          ? DocumentAuthenticationError.from(e, params)
          : DocumentUnavailableError.from(e, params);
      }
    }
    return {
      keep: () => {
        this._connected = { raw, client, tablePrefix: tablePrefix ?? '' };
      },
      close: () => {
        raw.destroy();
      },
    };
  }

  /**
   * Ends every call at `callTimeoutMs`, the SDK's own tries included (`requestTimeoutMs` bounds
   * one of them), and says of a write that ran out of time that it may have happened.
   */
  private _bound(raw: DynamoDBClient): void {
    const limitMs = this.resolved().callTimeoutMs ?? DOCUMENT_DYNAMODB_DEFAULT_CALL_TIMEOUT_MS;
    raw.middlewareStack.add(
      (next, context) => async (args) => {
        const op = (context as { commandName?: string }).commandName ?? 'call';
        const params = {
          connection: this.name,
          driver: this.tech,
          op,
          ...(WRITES.has(op) ? { isAmbiguous: true } : {}),
        };
        let timer: NodeJS.Timeout | undefined;
        try {
          const running = next(args);
          return await (limitMs === 0
            ? running
            : Promise.race([
                running,
                new Promise<never>((_resolve, reject) => {
                  timer = setTimeout(() => {
                    reject(new DocumentTimeoutError({ ...params, timeoutMs: limitMs }));
                  }, limitMs);
                }),
              ]));
        } catch (e) {
          throw WRITES.has(op) && !(e instanceof BaseError) && isCallTimeout(e)
            ? DocumentTimeoutError.from(e, params)
            : e;
        } finally {
          clearTimeout(timer);
        }
      },
      { step: 'initialize', name: 'leyyoCallLimit', priority: 'high' },
    );
  }

  /**
   * Refuses the next page of a read that ran out of its time: `queryTimeoutMs` since it began, or
   * the deadline of the call (`callDeadline`), so a scan ends once nobody waits for it.
   * @throws {DocumentTimeoutError} When it did.
   */
  checkRead(startedAt: number, collection: string): void {
    const timeoutMs = this.resolved().queryTimeoutMs ?? DOCUMENT_DYNAMODB_DEFAULT_QUERY_TIMEOUT_MS;
    const isOver = timeoutMs > 0 && performance.now() - startedAt >= timeoutMs;
    const left = callDeadline.remainingMs;
    if (isOver || (left !== undefined && left <= 0)) {
      throw new DocumentTimeoutError({
        connection: this.name,
        driver: this.tech,
        collection,
        op: 'query',
        ...(isOver ? { timeoutMs } : {}),
      });
    }
  }

  /**
   * The timeouts of the SDK's HTTP handler: `connectionTimeout` from `connectTimeoutMs` (5000) and
   * `requestTimeout` from `requestTimeoutMs` (30000), thrown as an error (`throwOnRequestTimeout`;
   * the handler only warns otherwise). Without them the handler waits for a connection as long as
   * the system does and for an answer until the socket has been quiet for 5 minutes, on every try.
   * The options win over the handler options of `.native({ requestHandler })`, which win over the
   * defaults; a handler given as an instance is kept as it is.
   */
  private _requestHandler(): Pick<DynamoDBClientConfig, 'requestHandler'> {
    const given = this._library.requestHandler;
    if (typeof given === 'object' && 'handle' in given) {
      return {};
    }
    const options = this.resolved();
    const nativeMs = (name: 'connectionTimeout' | 'requestTimeout'): number | undefined => {
      const value: unknown = given === undefined ? undefined : Reflect.get(given, name);
      return typeof value === 'number' ? value : undefined;
    };
    const connectTimeoutMs =
      options.connectTimeoutMs ??
      nativeMs('connectionTimeout') ??
      DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS;
    const requestTimeoutMs =
      options.requestTimeoutMs ??
      nativeMs('requestTimeout') ??
      DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS;
    return {
      requestHandler: {
        ...(requestTimeoutMs > 0 ? { throwOnRequestTimeout: true } : {}),
        ...given,
        ...(connectTimeoutMs > 0 ? { connectionTimeout: connectTimeoutMs } : {}),
        ...(requestTimeoutMs > 0 ? { requestTimeout: requestTimeoutMs } : {}),
      },
    };
  }

  /** Closes the connection. */
  protected shut(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    this._indexes.clear();
    connected?.raw.destroy();
    return Promise.resolve();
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
  collection(name: string): DynamoCollection {
    return new DynamoCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.native.send(
        new (dynamodbSdk.get().lib.ScanCommand)({ TableName: 'leyyo_ping', Limit: 1 }),
      );
    } catch (e) {
      if (!REACHED.has(nameOf(e) ?? '')) {
        throw mapError(e, { connection: this.name, driver: this.tech, op: 'ping' });
      }
    }
  }

  /**
   * DynamoDB has no interactive transactions: the work runs on a `BufferedTransaction` and its
   * writes go in one `TransactWriteItems`, each under the CAS it read, with a check that what was
   * only read did not change. At most 100 documents.
   * @throws {DeveloperError} `leyyo.document.dynamodb.transaction-too-large`.
   */
  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    // Every read of the store is strongly consistent.
    const tx = new BufferedTransaction((c, k) => c.get(k));
    const result = await work(tx);
    const writes = tx.writes;
    const reads = tx.reads;
    if (writes.length === 0) {
      return result;
    }
    if (writes.length + reads.length > MAX_TRANSACTION_ITEMS) {
      throw new DeveloperError(
        'leyyo.document.dynamodb.transaction-too-large',
        `A transaction of the DynamoDB store "${this.name}" holds more than ${String(MAX_TRANSACTION_ITEMS)} documents`,
        {
          connection: this.name,
          driver: this.tech,
          documents: writes.length + reads.length,
          hint: `TransactWriteItems takes at most ${String(MAX_TRANSACTION_ITEMS)} items; every document read or written in the transaction is one.`,
          fix: 'Read and write fewer documents in one transaction: split the work into several transactions, or write the rest outside it.',
        },
      );
    }
    // The copies of the indexed paths go with every written item.
    const states = new Map<string, DynamoTableState>();
    for (const write of writes) {
      const table = (write.collection as DynamoCollection).table;
      if (!states.has(table)) {
        states.set(table, await this._indexes.of(table));
      }
    }
    const items = [
      ...writes.map((w) => this._writeItem(w, states)),
      ...reads.map((r) => this._checkItem(r)),
    ];
    try {
      await this.native.send(
        new (dynamodbSdk.get().lib.TransactWriteCommand)({ TransactItems: items }),
      );
    } catch (e) {
      throw this._cancelled(e, writes, reads);
    }
    // A transaction that outlived the indexes it read writes the copies of its items again.
    for (const [table, state] of states) {
      const own = writes.filter(
        (w) => w.op !== 'remove' && (w.collection as DynamoCollection).table === table,
      );
      await this._indexes.catchUp(
        table,
        own[0]?.collection.name ?? table,
        state,
        own.map((w) => w.key),
      );
    }
    return result;
  }

  /** A write of a transaction, with its condition. */
  private _writeItem(
    write: BufferedWrite,
    states: ReadonlyMap<string, DynamoTableState>,
  ): NonNullable<TransactWriteCommand['input']['TransactItems']>[number] {
    const table = (write.collection as DynamoCollection).table;
    const guard =
      write.op === 'insert'
        ? { ConditionExpression: 'attribute_not_exists(pk)' }
        : {
            ConditionExpression: 'cas = :cas',
            ExpressionAttributeValues: { ':cas': write.cas ?? '' },
          };
    if (write.op === 'remove') {
      return { Delete: { TableName: table, Key: { pk: write.key }, ...guard } };
    }
    return {
      Put: {
        TableName: table,
        Item: {
          ...dynamoIndexKey.copies(write.value ?? {}, states.get(table)?.paths ?? []),
          pk: write.key,
          [BODY]: write.value ?? {},
          cas: newCas(),
        },
        ...guard,
      },
    };
  }

  /** A check that a document only read did not change. */
  private _checkItem(
    read: BufferedRead,
  ): NonNullable<TransactWriteCommand['input']['TransactItems']>[number] {
    const table = (read.collection as DynamoCollection).table;
    return {
      ConditionCheck: {
        TableName: table,
        Key: { pk: read.key },
        ...(read.isFound
          ? {
              ConditionExpression: 'cas = :cas',
              ExpressionAttributeValues: { ':cas': read.cas ?? '' },
            }
          : { ConditionExpression: 'attribute_not_exists(pk)' }),
      },
    };
  }

  /** The error of a cancelled transaction: the first failed condition, by its item. */
  private _cancelled(
    e: unknown,
    writes: readonly BufferedWrite[],
    reads: readonly BufferedRead[],
  ): unknown {
    if (nameOf(e) !== 'TransactionCanceledException') {
      return mapError(e, { connection: this.name, driver: this.tech, op: 'transaction' });
    }
    const reasons = (e as { CancellationReasons?: { Code?: string }[] }).CancellationReasons ?? [];
    const at = reasons.findIndex((r) => r.Code === 'ConditionalCheckFailed');
    const write = writes[at];
    const read = reads[at - writes.length];
    if (write !== undefined) {
      const params = { key: write.key, collection: write.collection.name };
      return write.op === 'insert'
        ? new DocumentExistsError(params)
        : new DocumentChangedError(params);
    }
    if (read !== undefined) {
      return new DocumentChangedError({ key: read.key, collection: read.collection.name });
    }
    // Cancelled for another reason: a conflict with another transaction, or throttling.
    return mapError(e, { connection: this.name, driver: this.tech, op: 'transaction' });
  }
}

/** A collection of `DocumentDynamodb`: a table. */
export class DynamoCollection extends DocumentCollection<DynamoDBDocumentClient> {
  private readonly _store: DocumentDynamodb;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  constructor(store: DocumentDynamodb, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The document client; the table is `table`. */
  get native(): DynamoDBDocumentClient {
    return this._store.native;
  }

  /** The name of the table: the store's prefix and the collection's name. */
  get table(): string {
    return `${this._store.connected.tablePrefix}${this.name}`;
  }

  /**
   * Creates the table (on demand capacity) unless it exists and waits until it is active. The
   * indexes are created with it: DynamoDB adds them to an existing table one at a time, minutes
   * each. `ensureIndex` finds them there, lets them settle, fills them and marks them ready.
   */
  protected override async writeCollection(indexes: readonly DocumentIndex[]): Promise<void> {
    const { raw } = this._store.connected;
    const declared = this._store.indexes.declared(indexes);
    try {
      await raw.send(
        new (dynamodbSdk.get().client.CreateTableCommand)({
          TableName: this.table,
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            ...declared.attributes,
          ],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
          ...(declared.indexes.length === 0 ? {} : { GlobalSecondaryIndexes: declared.indexes }),
        }),
      );
    } catch (e) {
      if (nameOf(e) !== 'ResourceInUseException') {
        throw mapError(e, {
          connection: this._store.name,
          driver: this._store.tech,
          collection: this.name,
          op: 'ensureCollection',
        });
      }
    }
    await dynamodbSdk
      .get()
      .client.waitUntilTableExists(
        { client: raw, minDelay: 1, maxDelay: 5, maxWaitTime: 120 },
        { TableName: this.table },
      );
    this._store.indexes.forget(this.table);
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const found = await this._call('get', key, () =>
      this.native.send(
        new (dynamodbSdk.get().lib.GetCommand)({
          TableName: this.table,
          Key: { pk: key },
          ConsistentRead: true,
        }),
      ),
    );
    return found.Item === undefined ? undefined : toRecord(found.Item as Item);
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    const byKey = new Map<string, DocumentRecord>();
    const unique = [...new Set(keys)];
    for (let at = 0; at < unique.length; at += MAX_BATCH_GET) {
      let pending: Record<string, unknown>[] = unique
        .slice(at, at + MAX_BATCH_GET)
        .map((k) => ({ pk: k }));
      // The keys a throttled table left unprocessed are asked again, with a growing wait and a
      // limit; only this error is tried again (the SDK retries its own throttling errors).
      let leftover: DocumentQuotaError | undefined;
      await retryTool.run(
        async () => {
          const found = await this._call('getMany', undefined, () =>
            this.native.send(
              new (dynamodbSdk.get().lib.BatchGetCommand)({
                RequestItems: { [this.table]: { Keys: pending, ConsistentRead: true } },
              }),
            ),
          );
          for (const item of (found.Responses?.[this.table] ?? []) as Item[]) {
            byKey.set(item.pk, toRecord(item));
          }
          pending = found.UnprocessedKeys?.[this.table]?.Keys ?? [];
          if (pending.length > 0) {
            leftover = new DocumentQuotaError({
              connection: this._store.name,
              driver: this._store.tech,
              collection: this.name,
              op: 'getMany',
              unprocessed: pending.length,
            });
            throw leftover;
          }
        },
        { ...UNPROCESSED_RETRY, isRetryable: (e) => e === leftover },
      );
    }
    return keys.map((k) => byKey.get(k));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return (await this.readOne(key)) !== undefined;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    const cas = newCas();
    const { item, state } = await this._item(key, value, cas);
    try {
      await this.native.send(
        new (dynamodbSdk.get().lib.PutCommand)({
          TableName: this.table,
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (e) {
      throw isConditionFailed(e)
        ? new DocumentExistsError({ key, collection: this.name })
        : mapError(e, this._params('insert', key));
    }
    await this._store.indexes.catchUp(this.table, this.name, state, [key]);
    return cas;
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._put('replace', key, value, options.cas);
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    const cas = newCas();
    const { item, state } = await this._item(key, value, cas);
    await this._call('upsert', key, () =>
      this.native.send(
        new (dynamodbSdk.get().lib.PutCommand)({
          TableName: this.table,
          Item: item,
        }),
      ),
    );
    await this._store.indexes.catchUp(this.table, this.name, state, [key]);
    return cas;
  }

  /** Reads the document, applies the patch and writes it back under the CAS it read. */
  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this.rewritePatch(key, patch, options, (value, cas) =>
      this._put('patch', key, value, cas),
    );
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    try {
      await this.native.send(
        new (dynamodbSdk.get().lib.DeleteCommand)({
          TableName: this.table,
          Key: { pk: key },
          ...this._guard(options.cas),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (e) {
      throw this._failed(e, 'remove', key);
    }
  }

  /**
   * A counter is a document `{ value }`, added to on the server, so it is atomic. When an index
   * covers the path `value`, its copy cannot be computed on the server: the counter is then read
   * and written back under its CAS, again when another caller got in between.
   * @throws {DocumentNotCounterError} When the document's `value` is not a number.
   */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    const state = await this._store.indexes.of(this.table);
    if (state.paths.includes('value')) {
      return this._incrementCopied(key, delta, initial);
    }
    const value = await this._incrementNative(key, delta, initial);
    // An index on `value` made while the step was under way: its copy follows.
    await this._store.indexes.catchUp(this.table, this.name, state, [key]);
    return value;
  }

  /** A counter step on the server; the counter is made with `initial` when it is missing. */
  private async _incrementNative(key: string, delta: number, initial: number): Promise<number> {
    for (;;) {
      try {
        const updated = await this.native.send(
          new (dynamodbSdk.get().lib.UpdateCommand)({
            TableName: this.table,
            Key: { pk: key },
            UpdateExpression: 'SET #v.#n = #v.#n + :d, cas = :cas',
            ConditionExpression: 'attribute_exists(pk)',
            ExpressionAttributeNames: { '#v': BODY, '#n': 'value' },
            ExpressionAttributeValues: { ':d': delta, ':cas': newCas() },
            ReturnValues: 'UPDATED_NEW',
          }),
        );
        return (updated.Attributes?.[BODY] as { value: number }).value;
      } catch (e) {
        if (!isConditionFailed(e)) {
          throw mapError(e, this._params('increment', key));
        }
      }
      try {
        await this.native.send(
          new (dynamodbSdk.get().lib.PutCommand)({
            TableName: this.table,
            Item: { pk: key, [BODY]: { value: initial }, cas: newCas() },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
        return initial;
      } catch (e) {
        // Another caller made the counter first: add to it.
        if (!isConditionFailed(e)) {
          throw mapError(e, this._params('increment', key));
        }
      }
    }
  }

  /** A counter step as a read and a write under the CAS, so the copy of `value` follows it. */
  private async _incrementCopied(key: string, delta: number, initial: number): Promise<number> {
    for (;;) {
      const found = await this.readOne(key);
      try {
        if (found === undefined) {
          await this.writeNew(key, { value: initial });
          return initial;
        }
        const current = found.value['value'];
        if (typeof current !== 'number') {
          throw new DocumentNotCounterError({ key, collection: this.name });
        }
        const next = current + delta;
        await this._put('increment', key, { ...found.value, value: next }, found.cas);
        return next;
      } catch (e) {
        // Another caller made or changed the counter first: read it again.
        if (
          !(e instanceof DocumentExistsError) &&
          !(e instanceof DocumentChangedError) &&
          !(e instanceof DocumentMissingError)
        ) {
          throw e;
        }
      }
    }
  }

  /**
   * Every condition but `ends`, `matches` (and their `not-`), `any`, lists too long for `IN` and
   * an `or` holding one of them is a filter of the scan.
   */
  protected override splitWhere(where: readonly DocumentWhere[]): DocumentSplit {
    const isRest = (w: DocumentWhere): boolean => {
      if ('any' in w) {
        return true;
      }
      if ('or' in w) {
        return w.or.some((branch) => branch.some(isRest));
      }
      return (
        ['ends', 'not-ends', 'matches', 'not-matches'].includes(w.op) ||
        (['in', 'not-in'].includes(w.op) && (w.values?.length ?? 0) > MAX_IN)
      );
    };
    return { native: where.filter((w) => !isRest(w)), rest: where.filter(isRest) };
  }

  /** A scan has no order: a sorted query runs on the scan path of the base. */
  protected override canOrder(orderBy: readonly DocumentOrder[]): boolean {
    return orderBy.length === 0;
  }

  /** DynamoDB groups nothing. */
  protected override canGroup(): boolean {
    return false;
  }

  /**
   * The documents of the native conditions, page by page: a `Query` when an index fits them.
   * @yields {DocumentRecord} Each document that matches them.
   */
  protected override async *scan(
    native: readonly DocumentWhere[],
    isConsistent: boolean,
  ): AsyncIterable<DocumentRecord> {
    for await (const item of this._items(native, isConsistent)) {
      yield toRecord(item);
    }
  }

  /**
   * An unsorted query: the pages of the `Query` or the scan, the window cut as they come. DynamoDB
   * cuts a page before it filters, so no `Limit` is sent: the pages are read until the window is
   * full or the key runs out.
   */
  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    const offset = query.offset ?? 0;
    const found: DocumentRecord[] = [];
    if (query.limit === 0) {
      return found;
    }
    let skipped = 0;
    for await (const item of this._items(
      query.where ?? [],
      query.isConsistent === true,
      query.select,
    )) {
      if (skipped < offset) {
        skipped++;
        continue;
      }
      found.push(toRecord(item));
      if (query.limit !== undefined && found.length >= query.limit) {
        break;
      }
    }
    return found;
  }

  /**
   * Counts on the server, page by page (`Select: COUNT`): the items of the index's key when an
   * index fits the conditions, the whole table otherwise.
   */
  protected async readCount(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
  ): Promise<number> {
    let count = 0;
    let start: Record<string, unknown> | undefined;
    const startedAt = performance.now();
    do {
      if (start !== undefined) {
        this._store.checkRead(startedAt, this.name);
      }
      const read = await this._readInput(where, isConsistent, start);
      const page = await this._page({ ...read, input: { ...read.input, Select: 'COUNT' } });
      count += page.Count ?? 0;
      start = page.LastEvaluatedKey;
    } while (start !== undefined);
    return count;
  }

  /**
   * Never called: `canGroup` sends every query of groups to the base.
   * @throws {DeveloperError} `leyyo.document.dynamodb.no-groups`.
   */
  protected readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    return Promise.reject(
      new DeveloperError(
        'leyyo.document.dynamodb.no-groups',
        'DynamoDB groups nothing; the base does',
        {
          collection: this.name,
          groupBy: query.groupBy,
          hint: 'canGroup sends every query of groups of DynamoDB to the base, so this method is never called; an application cannot reach it.',
          fix: 'This is a bug of leyyo; report it with the stack.',
        },
      ),
    );
  }

  /**
   * Creates a global secondary index: the first field is its partition key, the second (when
   * there is one) its sort key; further fields and the index's conditions are left out, since an
   * index only narrows what a query reads. A list index makes nothing (the scan answers those).
   * It waits until the index is active (`indexWaitMs`) and has settled (`indexRefreshMs` and the
   * allowance of a write under way after the call first saw it: by then every process that writes
   * the table knows the index), then gives the documents written before their copies; queries use
   * the index after that. A new index therefore takes at least that long, 65 s by default; the
   * waits of indexes asked at once overlap, and one scan fills those that have settled. An index
   * that is ready costs one `DescribeTable` and one read.
   * @throws {DeveloperError} `leyyo.document.dynamodb.invalid-index`,
   * `leyyo.document.dynamodb.index-differs`, `leyyo.document.dynamodb.invalid-fill-segments`.
   * @throws {DocumentTimeoutError} When the index is not active in time; calling again goes on.
   */
  protected async writeIndex(index: DocumentIndex): Promise<void> {
    if (index.isList === true) {
      return;
    }
    await this._store.indexes.ensure(this.table, this.name, index);
  }

  /**
   * Writes the copies of the indexed paths of every document again (`ix.{path}`, the keys of the
   * indexes). `ensureIndex` does it for a new index; this is for a table that was written to by a
   * process that did not know the index yet (it learns a new one within `indexRefreshMs`).
   * It reads the whole table.
   */
  async fillIndexes(): Promise<void> {
    await this._store.indexes.fill(this.table, this.name);
  }

  /**
   * The items of the native conditions, page by page: those of a `Query` when an index fits the
   * conditions, of a scan otherwise, with the conditions as the filter.
   * @yields {Item} Each item that matches them.
   */
  private async *_items(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
    select?: readonly string[],
  ): AsyncIterable<Item> {
    let start: Record<string, unknown> | undefined;
    const startedAt = performance.now();
    do {
      if (start !== undefined) {
        this._store.checkRead(startedAt, this.name);
      }
      const page = await this._page(await this._readInput(where, isConsistent, start, select));
      for (const item of (page.Items ?? []) as Item[]) {
        yield item;
      }
      start = page.LastEvaluatedKey;
    } while (start !== undefined);
  }

  /** Sends one page of a read. */
  private _page(
    read: ReadInput,
  ): Promise<Pick<ScanCommandOutput, 'Items' | 'Count' | 'LastEvaluatedKey'>> {
    const { lib } = dynamodbSdk.get();
    return this._call('query', undefined, () =>
      read.kind === 'query'
        ? this.native.send(new lib.QueryCommand(read.input))
        : this.native.send(new lib.ScanCommand(read.input)),
    );
  }

  /**
   * The input of a read. A global secondary index is only eventually consistent (DynamoDB refuses
   * `ConsistentRead` on one), so a consistent read is always a scan of the table. Otherwise the
   * planner chooses an index that is ready (`dynamoIndexPlanner`); its key conditions only narrow
   * the read, and every condition stays in the filter, so a `Query` answers what the scan would.
   */
  private async _readInput(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
    start: Record<string, unknown> | undefined,
    select?: readonly string[],
  ): Promise<ReadInput> {
    const plan = isConsistent
      ? undefined
      : dynamoIndexPlanner.plan(where, (await this._store.indexes.of(this.table)).usable);
    const expression = new DynamoExpression();
    if (plan === undefined) {
      // The marker item of the indexes is not a document.
      const marker = `${expression.attribute('pk')} <> ${expression.value(INDEX_MARKER)}`;
      const conditions = expression.filter(where);
      return {
        kind: 'scan',
        input: {
          ...this._input(expression, start, select),
          ConsistentRead: isConsistent,
          FilterExpression: conditions === undefined ? marker : `(${marker}) AND ${conditions}`,
        },
      };
    }
    const hash = `${expression.attribute(plan.hash.attribute)} = ${expression.value(plan.hash.value)}`;
    const { range } = plan;
    const sort = range === undefined ? undefined : expression.attribute(range.attribute);
    const [first, second] = (range?.values ?? []).map((v) => expression.value(v));
    const key =
      range === undefined || sort === undefined
        ? hash
        : range.op === 'eq'
          ? `${hash} AND ${sort} = ${first ?? ''}`
          : range.op === 'between'
            ? `${hash} AND ${sort} BETWEEN ${first ?? ''} AND ${second ?? ''}`
            : `${hash} AND begins_with(${sort}, ${first ?? ''})`;
    const filter = expression.filter(where);
    return {
      kind: 'query',
      input: {
        ...this._input(expression, start, select),
        IndexName: plan.index,
        KeyConditionExpression: key,
        ...(filter === undefined ? {} : { FilterExpression: filter }),
      },
    };
  }

  /** What a `Query` and a scan share; call it after the expressions used their placeholders. */
  private _input(
    expression: DynamoExpression,
    start: Record<string, unknown> | undefined,
    select?: readonly string[],
  ): ScanCommandInput {
    // The key and the CAS, and the selected paths of the body.
    const projection =
      select === undefined
        ? undefined
        : ['pk', 'cas', ...documentMatcher.selectPaths(select).map((p) => expression.path(p))].join(
            ', ',
          );
    return {
      TableName: this.table,
      ...(start === undefined ? {} : { ExclusiveStartKey: start }),
      ...(projection === undefined ? {} : { ProjectionExpression: projection }),
      ExpressionAttributeNames: expression.names,
      ExpressionAttributeValues: expression.values,
    };
  }

  /**
   * The item of a document: the key, the body, the CAS and the copies of the indexed paths, with
   * the state of the indexes the copies were made from.
   */
  private async _item(
    key: string,
    value: DocumentValue,
    cas: string,
  ): Promise<{ item: Record<string, unknown>; state: DynamoTableState }> {
    const state = await this._store.indexes.of(this.table);
    return {
      item: { ...dynamoIndexKey.copies(value, state.paths), pk: key, [BODY]: value, cas },
      state,
    };
  }

  /** Writes the whole body of an existing document, under a CAS when one is given. */
  private async _put(
    op: string,
    key: string,
    value: DocumentValue,
    cas: string | undefined,
  ): Promise<string> {
    const next = newCas();
    const { item, state } = await this._item(key, value, next);
    try {
      await this.native.send(
        new (dynamodbSdk.get().lib.PutCommand)({
          TableName: this.table,
          Item: item,
          ...this._guard(cas),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (e) {
      throw this._failed(e, op, key);
    }
    await this._store.indexes.catchUp(this.table, this.name, state, [key]);
    return next;
  }

  /** The condition of a write to an existing document, under a CAS when one is given. */
  private _guard(cas: string | undefined): {
    ConditionExpression: string;
    ExpressionAttributeValues?: Record<string, unknown>;
  } {
    return cas === undefined
      ? { ConditionExpression: 'attribute_exists(pk)' }
      : { ConditionExpression: 'cas = :cas', ExpressionAttributeValues: { ':cas': cas } };
  }

  /** Why a guarded write failed: changed when the old item came back, missing otherwise. */
  private _failed(e: unknown, op: string, key: string): unknown {
    const params = this._params(op, key);
    if (!isConditionFailed(e)) {
      return mapError(e, params);
    }
    return (e as { Item?: unknown }).Item === undefined
      ? new DocumentMissingError(params)
      : new DocumentChangedError(params);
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

  private async _call<T>(op: string, key: string | undefined, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw mapError(e, this._params(op, key));
    }
  }
}

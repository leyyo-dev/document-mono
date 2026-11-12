import { BaseError, DeveloperError } from '@leyyo/core';
import {
  BufferedTransaction,
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  type DocumentSettings,
  DocumentBase,
  DocumentUnavailableError,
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
  type DocumentSplit,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
} from '@leyyo/document';
import {
  CreateTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb';
import {
  BatchGetCommand,
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type ScanCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { randomUUID } from 'node:crypto';
import { DocumentDynamodbConfig, type DocumentDynamodbOptions } from './config/dynamodb.config.ts';
import { BODY, DynamoExpression, MAX_IN } from './expression.ts';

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
// Tries of a write guarded by the CAS it read, when the caller gave no CAS.
const MAX_TRIES = 5;

const UNAVAILABLE = new Set([
  'ProvisionedThroughputExceededException',
  'ThrottlingException',
  'RequestLimitExceeded',
  'InternalServerError',
  'ServiceUnavailable',
  'TimeoutError',
  'UnrecognizedClientException',
]);

/** The name of an SDK error, or `undefined`. */
function nameOf(e: unknown): string | undefined {
  return e instanceof Error ? e.name : undefined;
}

/** Whether the error is a failed condition of a write. */
function isConditionFailed(e: unknown): boolean {
  return nameOf(e) === 'ConditionalCheckFailedException';
}

/** Turns an SDK error into the error of the document base; unknown ones stay as they are. */
function mapError(e: unknown, params: Record<string, unknown>): unknown {
  if (e instanceof BaseError) {
    return e;
  }
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  const status = (e as { $metadata?: { httpStatusCode?: number } } | undefined)?.$metadata
    ?.httpStatusCode;
  if (
    UNAVAILABLE.has(nameOf(e) ?? '') ||
    (status !== undefined && status >= 500) ||
    (typeof code === 'string' &&
      ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'].includes(code))
  ) {
    return DocumentUnavailableError.from(e, params);
  }
  return e;
}

/** A new CAS. */
function newCas(): string {
  return randomUUID();
}

/** An item as a record. */
function toRecord(item: Item): DocumentRecord {
  return { key: item.pk, value: item.v, cas: item.cas };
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
 * A document store on Amazon DynamoDB: `DocumentDynamodb.create('main').dynamo({ region }).attach()`.
 * Missing options come from `DYNAMODB_*` when it connects. A collection is a table with the key as
 * its partition key (`pk`), the body in `v` and the CAS in `cas`; `collection.ensureCollection()`
 * creates it. Queries run as scans with a filter: DynamoDB filters natively, but never sorts or
 * groups a scan, so those run on the scan path of the base.
 */
export class DocumentDynamodb extends DocumentBase<
  DynamoDBDocumentClient,
  DocumentDynamodbOptions
> {
  private readonly _library: DynamoDBClientConfig;
  private _connected: Connected | undefined;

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
          store: this.name,
          hint: 'DocumentHost opens the stores at bootstrap; before it, native and connected have nothing to give.',
          fix: 'Read native in a method that runs after bootstrap (a request handler, a lifecycle hook), not in a constructor or at import.',
        },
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
   * Creates the client and lists one table, so a store that cannot be reached fails here.
   * @throws {ConfigLoadError} when the config of the store is wrong.
   */
  protected async open(): Promise<void> {
    if (this._connected !== undefined) {
      return;
    }
    const { region, endpoint, tablePrefix } = this.resolved();
    const raw = new DynamoDBClient({
      ...this._library,
      ...(region === undefined ? {} : { region }),
      ...(endpoint === undefined ? {} : { endpoint }),
    });
    const client = DynamoDBDocumentClient.from(raw, {
      marshallOptions: { removeUndefinedValues: true },
    });
    try {
      await client.send(new ScanCommand({ TableName: 'leyyo_ping', Limit: 1 }));
    } catch (e) {
      // A missing table answers too; only an unreachable endpoint fails the connect.
      if (nameOf(e) !== 'ResourceNotFoundException') {
        raw.destroy();
        throw DocumentUnavailableError.from(e, { store: this.name, op: 'connect' });
      }
    }
    this._connected = { raw, client, tablePrefix: tablePrefix ?? '' };
  }

  /** Closes the connection. */
  protected shut(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    connected?.raw.destroy();
    return Promise.resolve();
  }

  /**
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  collection(name: string): DynamoCollection {
    return new DynamoCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      await this.native.send(new ScanCommand({ TableName: 'leyyo_ping', Limit: 1 }));
    } catch (e) {
      if (nameOf(e) !== 'ResourceNotFoundException') {
        throw mapError(e, { store: this.name, op: 'ping' });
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
          store: this.name,
          documents: writes.length + reads.length,
          hint: `TransactWriteItems takes at most ${String(MAX_TRANSACTION_ITEMS)} items; every document read or written in the transaction is one.`,
          fix: 'Read and write fewer documents in one transaction: split the work into several transactions, or write the rest outside it.',
        },
      );
    }
    const items = [
      ...writes.map((w) => this._writeItem(w)),
      ...reads.map((r) => this._checkItem(r)),
    ];
    try {
      await this.native.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (e) {
      throw this._cancelled(e, writes, reads);
    }
    return result;
  }

  /** A write of a transaction, with its condition. */
  private _writeItem(
    write: BufferedWrite,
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
        Item: { pk: write.key, [BODY]: write.value ?? {}, cas: newCas() },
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
      return mapError(e, { store: this.name, op: 'transaction' });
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
    // Cancelled for another reason (a conflict with another transaction, throttling).
    return DocumentUnavailableError.from(e, { store: this.name, op: 'transaction' });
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
   * The same as `ensureCollection()`.
   * @deprecated Use `ensureCollection()`.
   */
  async ensureTable(): Promise<void> {
    await this.ensureCollection();
  }

  /** Creates the table (on demand capacity) unless it exists and waits until it is active. */
  protected override async writeCollection(): Promise<void> {
    const { raw } = this._store.connected;
    try {
      await raw.send(
        new CreateTableCommand({
          TableName: this.table,
          AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PAY_PER_REQUEST',
        }),
      );
    } catch (e) {
      if (nameOf(e) !== 'ResourceInUseException') {
        throw mapError(e, {
          store: this._store.name,
          collection: this.name,
          op: 'ensureCollection',
        });
      }
    }
    await waitUntilTableExists(
      { client: raw, minDelay: 1, maxDelay: 5, maxWaitTime: 120 },
      { TableName: this.table },
    );
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const found = await this._call(key, () =>
      this.native.send(
        new GetCommand({ TableName: this.table, Key: { pk: key }, ConsistentRead: true }),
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
      while (pending.length > 0) {
        const found = await this._call(undefined, () =>
          this.native.send(
            new BatchGetCommand({
              RequestItems: { [this.table]: { Keys: pending, ConsistentRead: true } },
            }),
          ),
        );
        for (const item of (found.Responses?.[this.table] ?? []) as Item[]) {
          byKey.set(item.pk, toRecord(item));
        }
        pending = found.UnprocessedKeys?.[this.table]?.Keys ?? [];
      }
    }
    return keys.map((k) => byKey.get(k));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return (await this.readOne(key)) !== undefined;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    const cas = newCas();
    try {
      await this.native.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: key, [BODY]: value, cas },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
    } catch (e) {
      throw isConditionFailed(e)
        ? new DocumentExistsError({ key, collection: this.name })
        : mapError(e, { key, collection: this.name });
    }
    return cas;
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._put(key, value, options.cas);
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    const cas = newCas();
    await this._call(key, () =>
      this.native.send(
        new PutCommand({ TableName: this.table, Item: { pk: key, [BODY]: value, cas } }),
      ),
    );
    return cas;
  }

  /** Reads the document, applies the patch and writes it back under the CAS it read. */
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
        return await this._put(key, patched(found.value, patch), found.cas ?? '');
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
      await this.native.send(
        new DeleteCommand({
          TableName: this.table,
          Key: { pk: key },
          ...this._guard(options.cas),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (e) {
      throw this._failed(e, key);
    }
  }

  /** A counter is a document `{ value }`, added to on the server, so it is atomic. */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    for (;;) {
      try {
        const updated = await this.native.send(
          new UpdateCommand({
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
          throw mapError(e, { key, collection: this.name });
        }
      }
      try {
        await this.native.send(
          new PutCommand({
            TableName: this.table,
            Item: { pk: key, [BODY]: { value: initial }, cas: newCas() },
            ConditionExpression: 'attribute_not_exists(pk)',
          }),
        );
        return initial;
      } catch (e) {
        // Another caller made the counter first: add to it.
        if (!isConditionFailed(e)) {
          throw mapError(e, { key, collection: this.name });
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
   * The documents of the native conditions, page by page.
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

  /** An unsorted query: the scan's pages, the window cut as they come. */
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

  /** Counts on the server, page by page (`Select: COUNT`); it still reads the whole table. */
  protected async readCount(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
  ): Promise<number> {
    let count = 0;
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this._call(undefined, () =>
        this.native.send(
          new ScanCommand({ ...this._scanInput(where, isConsistent, start), Select: 'COUNT' }),
        ),
      );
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
   * Creates nothing: every query is a scan, which no secondary index speeds up. Queries through a
   * global secondary index are a later phase.
   */
  protected writeIndex(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * The items of a scan with the native conditions as its filter, page by page.
   * @yields {Item} Each item that matches them.
   */
  private async *_items(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
    select?: readonly string[],
  ): AsyncIterable<Item> {
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this._call(undefined, () =>
        this.native.send(new ScanCommand(this._scanInput(where, isConsistent, start, select))),
      );
      for (const item of (page.Items ?? []) as Item[]) {
        yield item;
      }
      start = page.LastEvaluatedKey;
    } while (start !== undefined);
  }

  private _scanInput(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
    start: Record<string, unknown> | undefined,
    select?: readonly string[],
  ): ScanCommandInput {
    const expression = new DynamoExpression();
    const filter = expression.filter(where);
    // The key and the CAS, and the selected paths of the body.
    const projection =
      select === undefined
        ? undefined
        : ['pk', 'cas', ...documentMatcher.selectPaths(select).map((p) => expression.path(p))].join(
            ', ',
          );
    return {
      TableName: this.table,
      ConsistentRead: isConsistent,
      ...(start === undefined ? {} : { ExclusiveStartKey: start }),
      ...(filter === undefined ? {} : { FilterExpression: filter }),
      ...(projection === undefined ? {} : { ProjectionExpression: projection }),
      // DynamoDB refuses a name the expressions do not use: an empty select names no path.
      ...(filter === undefined && (select ?? []).length === 0
        ? {}
        : { ExpressionAttributeNames: expression.names }),
      ...(Object.keys(expression.values).length === 0
        ? {}
        : { ExpressionAttributeValues: expression.values }),
    };
  }

  /** Writes the whole body of an existing document, under a CAS when one is given. */
  private async _put(key: string, value: DocumentValue, cas: string | undefined): Promise<string> {
    const next = newCas();
    try {
      await this.native.send(
        new PutCommand({
          TableName: this.table,
          Item: { pk: key, [BODY]: value, cas: next },
          ...this._guard(cas),
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        }),
      );
    } catch (e) {
      throw this._failed(e, key);
    }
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
  private _failed(e: unknown, key: string): unknown {
    if (!isConditionFailed(e)) {
      return mapError(e, { key, collection: this.name });
    }
    const params = { key, collection: this.name };
    return (e as { Item?: unknown }).Item === undefined
      ? new DocumentMissingError(params)
      : new DocumentChangedError(params);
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

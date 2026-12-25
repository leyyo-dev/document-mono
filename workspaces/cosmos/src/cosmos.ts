import { BaseError, DeveloperError, networkErrors, transportPolicy } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentCollection,
  DocumentConflictError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  type DocumentSettings,
  DocumentAuthenticationError,
  DocumentBase,
  DocumentQuotaError,
  DocumentStoreError,
  DocumentTimeoutError,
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
  type DocumentOpened,
} from '@leyyo/document';
import type {
  Container,
  CosmosClient,
  CosmosClientOptions,
  Database,
  Item as CosmosItem,
  JSONObject,
  OperationInput,
  OperationResponse,
  PluginConfig,
} from '@azure/cosmos';
import { azureCredentials } from '@leyyo/cloud-azure';
import { createHash } from 'node:crypto';
import {
  DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentCosmosConfig,
  type DocumentCosmosOptions,
} from './config/cosmos.config.ts';
import { CallLimit, type LimitedCall } from './call-limit.ts';
import { BODY, CosmosSql } from './sql.ts';

/**
 * The partition key value of a document, from its collection and key. Documents of one value
 * share a logical partition (at most 20 GB), and a transaction stays inside one value.
 */
export type CosmosPartitioner = (collection: string, key: string) => string;

/** What `.native(...)` takes: the SDK's client options and the partitioner of the documents. */
export interface DocumentCosmosNative {
  /** The SDK's client options (Entra ID credentials, connection policy, ...). */
  readonly client?: Partial<CosmosClientOptions>;
  /**
   * The partition key value of each document; one value for every document (`_`) when missing.
   * It must give the same value for a key every time.
   */
  readonly partitioner?: CosmosPartitioner;
}

/**
 * The setup of `DocumentCosmos`: `.configure(...)`, `.native(...)` with the SDK's client options and the partitioner, `.attach()`.
 */
export class DocumentCosmosSetup extends DocumentSetup<
  DocumentCosmos,
  DocumentCosmosOptions,
  DocumentCosmosOptions,
  DocumentCosmosNative
> {}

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
// An internal failure: an answer of the service, or of a gateway in front of it.
const GATEWAY_FAILED = 500;
// The header every answer of the service carries, also a failed one.
const ACTIVITY_HEADER = 'x-ms-activity-id';
// A store that answers is reached (dsr.10.1): a 503 is a busy moment (a 429), a 500 the store's
// own failure; only a socket that cannot reach it takes the connection down.
const BUSY = 503;
// The status codes of a call that ran out of time (408), and the code of the SDK's own timeout.
const TIMEOUT = 408;
const SDK_TIMEOUT = 'TimeoutError';
// Too many request units: the store is busy, not down (429).
const QUOTA = 429;
// "Retry with": another write to the same document got in the way.
const RETRY_WITH = 449;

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
  if (status === 401) {
    return DocumentAuthenticationError.from(e, params);
  }
  if (status === QUOTA || status === BUSY) {
    return DocumentQuotaError.from(e, params);
  }
  if (status === RETRY_WITH) {
    return DocumentConflictError.from(e, params);
  }
  const code: unknown =
    typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  if (status === TIMEOUT || code === SDK_TIMEOUT) {
    return DocumentTimeoutError.from(e, params);
  }
  if (typeof code === 'string' && networkErrors.codes.has(code)) {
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

/**
 * A document store on Azure Cosmos DB, NoSQL API:
 * `DocumentCosmos.create().configure(DOCUMENT_COSMOS_CONFIG).attach()` reads `DOCUMENT_COSMOS_*`,
 * `.configure({ endpoint, key, database })` takes the options; without a key the Entra ID options of
 * `@leyyo/cloud-azure` (or `DefaultAzureCredential`) authenticate. Every collection of the store lives in one container
 * partitioned by `/pk`; the partitioner of the setup gives each document its value. A transaction
 * is one transactional batch: it may span collections, but only documents of one partition key
 * value. The CAS is the item's ETag.
 */
export class DocumentCosmos extends DocumentBase<CosmosClient, DocumentCosmosOptions> {
  private readonly _library: DocumentCosmosNative;
  private readonly _partitioner: CosmosPartitioner;
  private _connected: Connected | undefined;
  /** The time limit of a whole call, for the store and its collections. */
  readonly callLimit = new CallLimit(() => this._limitMs());

  /** The setup of a Cosmos store. */
  static create(name?: string): DocumentCosmosSetup {
    return new DocumentCosmosSetup(
      name,
      (settings, n, library) => new DocumentCosmos(n, settings, library),
      DocumentCosmosConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentCosmosOptions, DocumentCosmosOptions>,
    library: DocumentCosmosNative | undefined,
  ) {
    super('cosmos', name, settings, library);
    this._library = library ?? {};
    this._partitioner = this._library.partitioner ?? (() => COSMOS_DEFAULT_PARTITION);
    // Options given in code are checked at attach; a config section when it is read.
    if ('options' in settings) {
      this._checkTransport(settings.options);
    }
  }

  /**
   * The options of the config, checked by the transport policy when they are read.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  protected override toOptions(values: DocumentCosmosOptions): DocumentCosmosOptions {
    this._checkTransport(values);
    return values;
  }

  /**
   * Reports the connection to the transport policy of `@leyyo/core` (common-1660): off loopback the
   * endpoint is `https://` with the certificate verified (an `agent` of `.native({ client })` with
   * `rejectUnauthorized: false` leaves it unverified), unless it has an exception (`insecure`). The
   * key or the Entra ID token goes with every request.
   * @throws {DeveloperError} `leyyo.core.transport.refused`, `leyyo.core.transport.no-reason`.
   */
  private _checkTransport(options: DocumentCosmosOptions): void {
    const agent = this._library.client?.agent as
      { readonly options?: { readonly rejectUnauthorized?: boolean } } | undefined;
    if (options.endpoint.trim() === '') {
      // No endpoint: the SDK refuses it when the store opens.
      return;
    }
    const isTls = /^https:/i.test(options.endpoint);
    transportPolicy.check({
      kind: 'cosmos',
      name: this.name,
      address: options.endpoint,
      tls: !isTls
        ? 'none'
        : agent?.options?.rejectUnauthorized === false
          ? 'unverified'
          : 'verified',
      hasCredentials: true,
      insecure: options.insecure,
      setting: 'DOCUMENT_COSMOS_ENDPOINT (https://), or DOCUMENT_COSMOS_INSECURE_REASON',
    });
  }

  /**
   * The SDK's client.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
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
        `The partitioner of the Cosmos DB store "${this.name}" gave no partition key for the collection "${collection}"`,
        {
          connection: this.name,
          driver: this.tech,
          collection,
          key,
          hint: 'Every document is written under a partition key value; the partitioner of .native(...) must give a non-empty string for every key.',
          fix: "Return a non-empty string for every key, e.g. .native({ partitioner: (collection, key) => key.split('::')[0] || '_' }).",
        },
      );
    }
    return pk;
  }

  /**
   * The client, the database and the container.
   * @throws {DeveloperError} `leyyo.document.not-open` before `connect`.
   */
  get connected(): Connected {
    if (this._connected === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The Cosmos DB client of the store "${this.name}" exists once the store is connected`,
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
   * Transactions are transactional batches, inside one partition key value; unique keys exist
   * only as set when a container is made.
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: true, hasDateType: false };
  }

  /**
   * Creates the client and reads the account, so a store that cannot be reached fails here. It
   * signs with the account `key` when set, else with the Entra ID credentials of
   * `@leyyo/cloud-azure` (`DefaultAzureCredential` without a source), unless `.native({ client })`
   * gives `aadCredentials` or a `tokenProvider` of its own.
   * @throws {ConfigLoadError} when the config of the store is missing or wrong.
   * @throws {DeveloperError} `leyyo.document.cosmos.repeated-credential` with a key and an Entra ID
   * source; `leyyo.cloud.azure.*` when the Entra ID options don't fit together.
   */
  protected async open(signal?: AbortSignal): Promise<DocumentOpened | undefined> {
    if (this._connected !== undefined) {
      return undefined;
    }
    const options = this.resolved();
    const { endpoint, key, database, container } = options;
    if (key !== undefined && azureCredentials.hasSource(options)) {
      throw new DeveloperError(
        'leyyo.document.cosmos.repeated-credential',
        'A Cosmos DB store takes the account key or Entra ID options, not both',
        {
          connection: this.name,
          driver: this.tech,
          hint: 'The client authenticates one way; with both it would be unclear which one the calls use.',
          fix: `Keep one on the "${this.name}" store: DOCUMENT_COSMOS_KEY, or the Entra ID options (DOCUMENT_COSMOS_CLIENT_SECRET, _CLIENT_CERTIFICATE_PATH, _FEDERATED_TOKEN_FILE, _MANAGED_IDENTITY_CLIENT_ID).`,
        },
      );
    }
    // The SDK takes `plugins` but leaves it out of the type of its options.
    const given = this._library.client as
      (Partial<CosmosClientOptions> & { readonly plugins?: readonly PluginConfig[] }) | undefined;
    // `0` keeps the SDK's own default. A smaller `requestTimeout` of `.native(...)` stays the limit
    // of one request, so the SDK can try another region within the limit of the call.
    const limitMs = this._limitMs();
    const requestTimeout = Math.min(given?.connectionPolicy?.requestTimeout ?? limitMs, limitMs);
    // Loaded on the first open (Node keeps it once loaded): importing the driver loads no SDK.
    const { CosmosClient } = await import('@azure/cosmos');
    const clientOptions: CosmosClientOptions & { readonly plugins: readonly PluginConfig[] } = {
      ...given,
      plugins: [...(given?.plugins ?? []), this.callLimit.plugin],
      ...(requestTimeout > 0
        ? { connectionPolicy: { ...given?.connectionPolicy, requestTimeout } }
        : {}),
      endpoint,
      ...(key !== undefined
        ? { key }
        : given?.aadCredentials !== undefined || given?.tokenProvider !== undefined
          ? {}
          : { aadCredentials: azureCredentials.credentialOf(options) }),
    };
    // Outside the limited call: the client's background refresh must not run under its signal.
    const client = new CosmosClient(clientOptions);
    try {
      // The signal of a shared first open stops the probe when the open is given up.
      await this.callLimit.run({ params: this._params('connect'), signal }, () =>
        client.getDatabaseAccount(),
      );
    } catch (e) {
      client.dispose();
      const params = this._params('connect');
      const status = statusOf(e);
      // A refused key or grant is no account that is away: trying it again never helps.
      throw status === 401 || status === 403
        ? DocumentAuthenticationError.from(e, params)
        : DocumentUnavailableError.from(e, params);
    }
    const db = client.database(database);
    return {
      keep: () => {
        this._connected = {
          client,
          database: db,
          container: db.container(container ?? DEFAULT_CONTAINER),
        };
      },
      close: () => {
        client.dispose();
      },
    };
  }

  /**
   * The limit of a call: the options win over `.native(...)`; without either, the ceiling of
   * dsr.10.3.
   */
  private _limitMs(): number {
    return (
      this.resolved().requestTimeoutMs ??
      this._library.client?.connectionPolicy?.requestTimeout ??
      DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS
    );
  }

  /** What the errors of a call of the store carry. */
  private _params(op: string): Record<string, unknown> {
    return { connection: this.name, driver: this.tech, op };
  }

  /** Closes the connection. */
  protected shut(): Promise<void> {
    const connected = this._connected;
    this._connected = undefined;
    connected?.client.dispose();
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
  collection(name: string): CosmosCollection {
    return new CosmosCollection(this, name);
  }

  protected async sendPing(): Promise<void> {
    try {
      const { native } = this;
      await this.callLimit.run({ params: this._params('ping') }, () => native.getDatabaseAccount());
    } catch (e) {
      throw mapError(e, { connection: this.name, driver: this.tech, op: 'ping' });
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
        `A transaction of the Cosmos DB store "${this.name}" spans several partition key values`,
        {
          connection: this.name,
          driver: this.tech,
          partitions,
          hint: 'A Cosmos DB transactional batch runs in one logical partition; documents of several partition key values cannot commit together.',
          fix: 'Touch only documents of one partition key value in a transaction (keys the partitioner maps alike, e.g. one tenant), or write the others outside it.',
        },
      );
    }
    if (steps.length > MAX_BATCH_OPERATIONS) {
      throw new DeveloperError(
        'leyyo.document.cosmos.transaction-too-large',
        `A transaction of the Cosmos DB store "${this.name}" holds more than ${String(MAX_BATCH_OPERATIONS)} documents`,
        {
          connection: this.name,
          driver: this.tech,
          documents: steps.length,
          hint: `A Cosmos DB transactional batch takes at most ${String(MAX_BATCH_OPERATIONS)} operations; every document read or written is one.`,
          fix: 'Read and write fewer documents in one transaction: split the work into several transactions, or write the rest outside it.',
        },
      );
    }
    await this.callLimit.run({ params: this._params('transaction'), isWrite: true }, () =>
      this._batch(steps, partitions[0] ?? COSMOS_DEFAULT_PARTITION),
    );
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
    // Without the failed step, the ones it may be.
    const about = step === undefined ? steps : [step];
    const params = {
      connection: this.name,
      driver: this.tech,
      op: 'transaction',
      collection: [...new Set(about.map((i) => i.collection))].join(', '),
      key: about.map((i) => i.key).join(', '),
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
        `A transaction of the Cosmos DB store "${this.name}" holds more than 2 MB`,
        {
          connection: this.name,
          driver: this.tech,
          documents: steps.length,
          hint: 'A Cosmos DB transactional batch carries at most 2 MB of documents.',
          fix: 'Write fewer or smaller documents in one transaction: split the work into several transactions.',
        },
      );
    }
    if (cause === undefined) {
      // An operation of the batch answers like a single call: busy, out of time or in conflict.
      const failed = { ...params, status };
      if (status === QUOTA || status === BUSY) {
        return new DocumentQuotaError(failed);
      }
      if (status === TIMEOUT) {
        return new DocumentTimeoutError(failed);
      }
      if (status === RETRY_WITH) {
        return new DocumentConflictError(failed);
      }
      return new DocumentStoreError(failed);
    }
    return mapError(cause, params);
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
        `A transaction of the Cosmos DB store "${this.name}" writes the collection "${collection.name}" of another store`,
        {
          connection: this.name,
          driver: this.tech,
          collection: collection.name,
          hint: 'A transaction commits in one container of its own store; a collection of another store cannot join it.',
          fix: `Take the collection from the store of the transaction: documents.get('${this.name}').collection('${collection.name}').`,
        },
      );
    }
    return collection;
  }
}

/**
 * A collection of `DocumentCosmos`: the items of the store's container whose `c` is its name, each
 * in the partition the store's partitioner gives it.
 */
export class CosmosCollection extends DocumentCollection<Container> {
  private readonly _store: DocumentCosmos;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  constructor(store: DocumentCosmos, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The container of the store, shared by all its collections. */
  get native(): Container {
    return this._store.connected.container;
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

  /**
   * Creates the database and the store's container (partitioned by `/pk`) unless they exist. With
   * Entra ID (no account key) the data-plane roles of Cosmos DB cannot create databases or
   * containers: create them beforehand (portal, Bicep, Terraform, the management SDK), or give the
   * account key to the migration.
   */
  protected override async writeCollection(): Promise<void> {
    const { client, database, container } = this._store.connected;
    await this._write('create-collection', undefined, async () => {
      await client.databases.createIfNotExists({ id: database.id });
      await database.containers.createIfNotExists({
        id: container.id,
        partitionKey: { paths: ['/pk'] },
      });
    });
  }

  protected async readOne(key: string): Promise<DocumentRecord | undefined> {
    const found = await this._read('get', key, () => this._native(key).read<Item>());
    return found.resource === undefined ? undefined : toRecord(found.resource);
  }

  /** The keys one by one, at most `DOCUMENT_READ_CONCURRENCY` at once. */
  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return this._limited('get-many', undefined, () => this.readEach(keys, (k) => this.readOne(k)));
  }

  protected async checkExists(key: string): Promise<boolean> {
    return (await this.readOne(key)) !== undefined;
  }

  protected async writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    return this._limited('insert', key, () => this._create('insert', key, value), true);
  }

  protected async writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._limited(
      'replace',
      key,
      () => this._replace('replace', key, value, options.cas),
      true,
    );
  }

  protected async writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    const written = await this._write('upsert', key, () =>
      this.native.items.upsert(this.itemOf(key, value)),
    );
    return written.etag;
  }

  /** Reads the document, applies the patch and replaces it under the ETag it read. */
  protected async writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    return this._limited(
      'patch',
      key,
      () =>
        this.rewritePatch(key, patch, options, (value, cas) =>
          this._replace('patch', key, value, cas),
        ),
      true,
    );
  }

  protected async writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    return this._limited('remove', key, () => this._remove(key, options.cas), true);
  }

  private async _remove(key: string, cas: string | undefined): Promise<void> {
    try {
      await this._native(key).delete(this._ifMatch(cas));
    } catch (e) {
      throw this._failed(e, 'remove', key);
    }
  }

  /** A counter is a document `{ value }`, added to by a patch (`incr`), so it is atomic. */
  protected async writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    return this._limited('increment', key, () => this._increment(key, delta, initial), true);
  }

  private async _increment(key: string, delta: number, initial: number): Promise<number> {
    for (;;) {
      try {
        const patched = await this._native(key).patch<Item>([
          { op: 'incr', path: `/${BODY}/value`, value: delta },
        ]);
        return (patched.resource?.v as { value: number }).value;
      } catch (e) {
        if (statusOf(e) !== 404) {
          throw mapError(e, this._params('increment', key));
        }
      }
      try {
        await this._create('increment', key, { value: initial });
        return initial;
      } catch (e) {
        // Another caller made the counter first: add to it.
        if (!(e instanceof DocumentExistsError)) {
          throw e;
        }
      }
    }
  }

  /**
   * Cosmos DB leaves out of a sort the items that lack its property; so it sorts only by one path
   * that a native condition has (which leaves them out too). The key follows as the last sort
   * key, so the container needs a composite index of the two (`readQuery`).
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
      native.some(
        (w) => !('any' in w) && !('or' in w) && w.path === order?.path && w.op !== 'undefined',
      )
    );
  }

  /**
   * A place of scalars is read in the statement (`CosmosSql.after`); one with a list or an object
   * is left to the base, which reads in the order of the sort past the place.
   */
  protected override canSeek(query: DocumentQuery): boolean {
    return query.after !== undefined && new CosmosSql().isSeekable(query.after);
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

  /**
   * The documents of a query, sorted by its paths and then by the key.
   * @throws {DeveloperError} `leyyo.document.cosmos.missing-composite-index` when the container has
   * no composite index for the sort; its `fix` names the index.
   */
  protected async readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    if (query.limit === 0) {
      return [];
    }
    const sql = new CosmosSql();
    const scope = this._scope(sql);
    // The key is the last sort key, so pages of one order never overlap or skip a document.
    const orderBy = query.orderBy ?? [];
    const isWindowed = query.offset !== undefined || query.limit !== undefined;
    const statement = [
      `SELECT ${query.select === undefined ? '*' : `c.id, c.k, c._etag, ${this._selected(sql, query.select)} AS ${BODY}`} FROM c WHERE ${scope} AND ${sql.where(query.where ?? [])}`,
      // A keyset page: strictly after the place, in the order written below.
      query.after === undefined ? '' : `AND (${sql.after(orderBy, query.after)})`,
      sql.orderBy(orderBy),
      // Cosmos DB takes OFFSET only with LIMIT.
      isWindowed
        ? `OFFSET ${sql.value(query.offset ?? 0)} LIMIT ${sql.value(query.limit ?? 2_147_483_647)}`
        : '',
    ].join(' ');
    try {
      const found = await this._read('query', undefined, () =>
        this.native.items.query<Item>({ query: statement, parameters: sql.parameters }).fetchAll(),
      );
      return found.resources.map(toRecord);
    } catch (e) {
      throw (
        sql.indexError(e, orderBy, {
          collection: this.name,
          container: this._store.connected.container.id,
        }) ?? e
      );
    }
  }

  protected async readCount(where: readonly DocumentWhere[]): Promise<number> {
    const sql = new CosmosSql();
    const statement = `SELECT VALUE COUNT(1) FROM c WHERE ${this._scope(sql)} AND ${sql.where(where)}`;
    const found = await this._read('count', undefined, () =>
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
          hint: 'canGroup sends every query of groups of Cosmos DB to the base, so this method is never called; an application cannot reach it.',
          fix: 'This is a bug of leyyo; report it with the stack.',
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
    op: string,
    key: string,
    value: DocumentValue,
    cas: string | undefined,
  ): Promise<string | undefined> {
    try {
      const written = await this._native(key).replace(this.itemOf(key, value), this._ifMatch(cas));
      return written.etag;
    } catch (e) {
      throw this._failed(e, op, key);
    }
  }

  /**
   * Creates the item of a new document and gives its ETag. A taken key is 409 on the service
   * (`DocumentExistsError`, by `mapError`). The Linux emulator (`vnext-preview`, build of
   * 2026-10-19) answers a taken id with a 500 of its gateway instead, so such an answer is told
   * apart by a read of the key (`_isTaken`).
   */
  private async _create(
    op: string,
    key: string,
    value: DocumentValue,
  ): Promise<string | undefined> {
    const params = this._params(op, key);
    try {
      const written = await this.native.items.create(this.itemOf(key, value));
      return written.etag;
    } catch (e) {
      if (this._isGatewayFailure(e) && (await this._isTaken(key))) {
        throw new DocumentExistsError(params);
      }
      throw mapError(e, params);
    }
  }

  /**
   * Whether an error is a 500 that the Cosmos DB service did not write: every answer of the
   * service, also a failed one, carries its activity id (`x-ms-activity-id`); the emulator's
   * gateway leaves it out when it fails itself.
   */
  private _isGatewayFailure(e: unknown): boolean {
    if (statusOf(e) !== GATEWAY_FAILED) {
      return false;
    }
    const answer = e as { activityId?: unknown; headers?: Record<string, unknown> };
    return answer.activityId === undefined && answer.headers?.[ACTIVITY_HEADER] === undefined;
  }

  /** Whether the key has a document; a read that fails says no, so the first error comes out. */
  private async _isTaken(key: string): Promise<boolean> {
    try {
      const found = await this._native(key).read<Item>();
      return found.resource !== undefined;
    } catch {
      return false;
    }
  }

  private _ifMatch(cas: string | undefined): {
    accessCondition?: { type: string; condition: string };
  } {
    return cas === undefined ? {} : { accessCondition: { type: 'IfMatch', condition: cas } };
  }

  /** Why a guarded write failed: missing (404) or changed (412). */
  private _failed(e: unknown, op: string, key: string): unknown {
    const params = this._params(op, key);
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
   * The pages of a query, its errors mapped. Each page has the time limit of a call; the time the
   * caller takes with it does not count.
   * @yields {Item[]} The items of each page.
   */
  private async *_pages(pages: AsyncIterable<{ resources: Item[] }>): AsyncIterable<Item[]> {
    const iterator = pages[Symbol.asyncIterator]();
    try {
      for (;;) {
        const step = await this._read('query', undefined, () => iterator.next());
        if (step.done === true) {
          return;
        }
        yield step.value.resources;
      }
    } finally {
      // Never awaited: after a timeout the page it waits for may still be on its way.
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    }
  }

  /** What the errors of a call of the collection carry. */
  private _params(op: string, key: string | undefined): Record<string, unknown> {
    return {
      connection: this._store.name,
      driver: this._store.tech,
      op,
      ...(key === undefined ? {} : { key }),
      collection: this.name,
    };
  }

  /** Runs a call within the time limit of the store; its other errors come as they are. */
  private _limited<T>(
    op: string,
    key: string | undefined,
    call: () => Promise<T>,
    isWrite = false,
  ): Promise<T> {
    const limited: LimitedCall = { params: this._params(op, key), isWrite };
    return this._store.callLimit.run(limited, call);
  }

  /** Runs a read within the time limit, its errors mapped. */
  private async _read<T>(op: string, key: string | undefined, call: () => Promise<T>): Promise<T> {
    try {
      return await this._limited(op, key, call);
    } catch (e) {
      throw mapError(e, this._params(op, key));
    }
  }

  /** Runs a write within the time limit, its errors mapped. */
  private _write<T>(op: string, key: string | undefined, call: () => Promise<T>): Promise<T> {
    return this._limited(
      op,
      key,
      async () => {
        try {
          return await call();
        } catch (e) {
          throw mapError(e, this._params(op, key));
        }
      },
      true,
    );
  }
}

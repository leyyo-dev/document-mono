import { DeveloperError } from '@leyyo/core';
import {
  DocumentConflictError,
  DocumentTimeoutError,
  type DocumentIndex,
  type DocumentValue,
} from '@leyyo/document';
import type {
  AttributeDefinition,
  DynamoDBClient,
  GlobalSecondaryIndex,
  TableDescription,
} from '@aws-sdk/client-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT,
  DOCUMENT_DYNAMODB_MAX_INDEX_WRITE_GRACE_MS,
} from './config/dynamodb.config.ts';
import { dynamodbSdk } from './dynamodb-sdk.ts';
import { BODY } from './expression.ts';
import { dynamoIndexKey } from './index-key.ts';
import type { DynamoIndex } from './index-planner.ts';

/**
 * The key of the item that lists the filled indexes of a table (`ready`, a set of their names). A
 * document's key is at most 250 bytes, so no document has it; scans leave the item out.
 */
export const INDEX_MARKER = 'leyyo.indexes'.padEnd(256, '.');

/** The shortest allowance for a write under way, whatever `refreshMs` is. */
const MIN_WRITE_GRACE_MS = 100;
/** The global secondary indexes a table takes (the default quota of DynamoDB). */
const MAX_INDEXES = 20;
/** The shortest name DynamoDB takes for an index. */
const MIN_INDEX_NAME = 3;
/** The waits between two looks at an index that is being built: 100 ms doubling up to 5 s. */
const FIRST_POLL_MS = 100;
const MAX_POLL_MS = 5000;
/** Tries of a copy's write when the item changes in between. */
const MAX_FILL_TRIES = 5;
/**
 * The answers of `UpdateTable` while the table is busy: it is being updated, or another index of
 * it is being built (DynamoDB builds one global secondary index of a table at a time).
 */
const BUSY_TABLE = new Set(['ResourceInUseException', 'LimitExceededException']);

/** What the driver knows of a table's indexes. */
export interface DynamoTableState {
  /** Every path that has a copy (`ix.{path}`): the key paths of every index of the driver. */
  readonly paths: readonly string[];
  /** The indexes a query may use: active, and filled with the documents written before them. */
  readonly usable: readonly DynamoIndex[];
  /** When the read of this state began, on the monotonic clock (`performance.now()`). */
  readonly readAt: number;
}

/** The store the indexes belong to. */
export interface DynamoIndexHost {
  readonly name: string;
  readonly tech: string;
  readonly connected: { readonly raw: DynamoDBClient; readonly client: DynamoDBDocumentClient };
  mapError(e: unknown, op: string): unknown;
}

/** The waits of the indexes, in milliseconds, and the width of a fill. */
export interface DynamoIndexTimes {
  /** The longest wait for an index to become active; `0` for no limit. */
  readonly waitMs: number;
  readonly refreshMs: number;
  /** The segments a fill scans at once. */
  readonly fillSegmentCount: number;
}

/** The settled indexes of a table that wait for a fill, by name, and what their callers wait for. */
interface FillBatch {
  readonly names: Set<string>;
  readonly done: Promise<void>;
}

/** The fills of a table: the one under way and the one that begins when it ends. */
interface TableFills {
  running?: FillBatch | undefined;
  next?: FillBatch | undefined;
}

/** An item of a table as a fill reads it: the key, the body, the CAS and the copies. */
type RawItem = Record<string, unknown> & { pk: string; cas: string };

/**
 * The global secondary indexes of a store's tables: which exist (read with `DescribeTable`, kept
 * for `refreshMs`), creating one (`ensure`) and writing the copies of the documents written
 * before it (`fill`).
 *
 * An index goes through four steps. It is created (`UpdateTable`), and from then on every writer
 * that knows it writes the copies of its paths. It becomes `ACTIVE`. It settles: `settleMs` after
 * this process first saw it, every writer of the table has read the indexes again (a state is used
 * for `refreshMs`) and the writes built on an older state have landed; only then the documents are
 * given their copies, so no write without them can follow the fill. Then its name is written to
 * the marker item of the table, and only then queries use it: an index that is still being filled
 * would miss documents.
 *
 * The indexes of a table are created one at a time (DynamoDB builds one at a time), but they
 * settle side by side, each for its own `settleMs`, and one fill takes every index that has
 * settled when it begins; one that settles later waits for the next fill.
 *
 * Every process that writes a table must run with the same `refreshMs` as the one that creates
 * its indexes, or a shorter one: the wait is measured with the creator's.
 */
export class DynamoTableIndexes {
  private readonly _host: DynamoIndexHost;
  private readonly _times: () => DynamoIndexTimes;
  private readonly _tables = new Map<string, { at: number; loading: Promise<DynamoTableState> }>();
  private readonly _queues = new Map<string, Promise<void>>();
  private readonly _fills = new Map<string, TableFills>();
  /** When this process first saw an index that is not ready (`table\nindex`), monotonic. */
  private readonly _seen = new Map<string, number>();

  /** Takes the store and its waits. */
  constructor(host: DynamoIndexHost, times: () => DynamoIndexTimes) {
    this._host = host;
    this._times = times;
  }

  /**
   * The indexes of a table, read once and again when `refreshMs` have passed; concurrent first
   * reads share one. A table that does not exist has none.
   */
  of(table: string): Promise<DynamoTableState> {
    const cached = this._tables.get(table);
    // The monotonic clock: a wall clock set back would keep a state longer than `refreshMs`.
    const now = performance.now();
    if (cached !== undefined && now - cached.at < this._times().refreshMs) {
      return cached.loading;
    }
    const entry = { at: now, loading: this._load(table, now) };
    this._tables.set(table, entry);
    entry.loading.catch(() => {
      if (this._tables.get(table) === entry) {
        this._tables.delete(table);
      }
    });
    return entry.loading;
  }

  /** Forgets what was read of a table; the next call reads it again. */
  forget(table: string): void {
    this._tables.delete(table);
  }

  /**
   * The indexes of a table about to be created, for `CreateTable`: at most 20, the number a table
   * takes. One that `ensure` would refuse (its name, its paths) is left out, so the table is made
   * and `ensure` names the mistake.
   */
  declared(indexes: readonly DocumentIndex[]): {
    readonly attributes: AttributeDefinition[];
    readonly indexes: GlobalSecondaryIndex[];
  } {
    const names = new Set<string>();
    const attributes = new Set<string>();
    const out: GlobalSecondaryIndex[] = [];
    for (const { name, fields, isList } of indexes) {
      const paths = fields.slice(0, 2);
      if (
        out.length === MAX_INDEXES ||
        names.has(name) ||
        isList === true ||
        paths[0] === paths[1] ||
        name.length < MIN_INDEX_NAME ||
        !paths.every((p) => dynamoIndexKey.isIndexable(p))
      ) {
        continue;
      }
      names.add(name);
      const key = paths.map((p) => dynamoIndexKey.attribute(p));
      key.forEach((a) => attributes.add(a));
      out.push(this._definition(name, key));
    }
    return {
      attributes: [...attributes].map((a) => ({ AttributeName: a, AttributeType: 'S' })),
      indexes: out,
    };
  }

  /** Forgets every table; the store closed. */
  clear(): void {
    this._tables.clear();
  }

  /**
   * How long an index settles before it is filled, counted from the moment this process first saw
   * it: `refreshMs`, after which no writer uses a state read before the index existed, and the
   * allowance for a write built on such a state to land (`refreshMs` again, at least 100 ms and
   * at most `DOCUMENT_DYNAMODB_MAX_INDEX_WRITE_GRACE_MS`). A write that outlives it repairs its
   * own item (`catchUp`).
   */
  get settleMs(): number {
    const { refreshMs } = this._times();
    return (
      refreshMs +
      Math.min(DOCUMENT_DYNAMODB_MAX_INDEX_WRITE_GRACE_MS, Math.max(refreshMs, MIN_WRITE_GRACE_MS))
    );
  }

  /**
   * Called after a write landed, with the state its copies were made from and the keys it wrote.
   * A write that ended within `settleMs` of the read of its state does nothing here: a new index
   * waits that long before its fill, which reaches the item. One that took longer (retries, a
   * throttled table) reads the indexes again and, when the indexed paths changed in between,
   * writes the copies of its items under their CAS.
   * @throws {DocumentConflictError} When an item keeps changing while its copies are written.
   */
  async catchUp(
    table: string,
    collection: string,
    used: DynamoTableState,
    keys: readonly string[],
  ): Promise<void> {
    if (performance.now() - used.readAt < this.settleMs) {
      return;
    }
    const { paths } = await this.of(table);
    if (paths.length === used.paths.length && paths.every((p) => used.paths.includes(p))) {
      return;
    }
    for (const key of keys) {
      await this._fillItem(table, collection, await this._read(table, key), paths);
    }
  }

  /**
   * Creates the index unless it exists, waits until it is active and has settled (`settleMs`
   * after this process first saw it), fills it and marks it ready. An index that is ready is left
   * alone; one that is not (an earlier call gave up, or failed) goes on from where it is. Calls
   * for one table may overlap: their indexes are created one after the other, each settles for
   * its own time, and one scan fills those that have settled.
   * @throws {DeveloperError} `leyyo.document.dynamodb.invalid-index`,
   * `leyyo.document.dynamodb.index-differs`, `leyyo.document.dynamodb.invalid-fill-segments`.
   * @throws {DocumentTimeoutError} When the index is not active after `waitMs`.
   */
  async ensure(table: string, collection: string, index: DocumentIndex): Promise<void> {
    const previous = this._queues.get(table) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this._make(table, collection, index));
    // The queue holds an index until it is active, not while it settles.
    const queued = run.then(() => undefined);
    this._queues.set(table, queued);
    let seenAt: number | undefined;
    try {
      await queued;
      seenAt = await run;
    } finally {
      if (this._queues.get(table) === queued) {
        this._queues.delete(table);
      }
    }
    if (seenAt !== undefined) {
      // Until then a writer may still write without the copies; a fill before it could be
      // followed by such a write, and readers would miss its document.
      const leftMs = seenAt + this.settleMs - performance.now();
      if (leftMs > 0) {
        await sleep(Math.ceil(leftMs));
      }
      await this._fillSettled(table, collection, index.name);
    }
    this._seen.delete(`${table}\n${index.name}`);
    this.forget(table);
  }

  /**
   * Gives every item of the table the copies of the indexed paths, and takes those of paths no
   * longer indexed away: a consistent parallel scan of the whole table (`fillSegmentCount`
   * segments at once, each page by page) and a conditional write per item that differs (under its
   * CAS, which stays as it is). An item whose copies are right is read and not written.
   * @throws {DeveloperError} `leyyo.document.dynamodb.invalid-fill-segments`.
   * @throws {DocumentConflictError} When an item keeps changing while its copies are written.
   */
  async fill(table: string, collection: string): Promise<void> {
    const count = this._segmentCount(collection);
    this.forget(table);
    // The first failure stops the other segments at their next page.
    const run = { isFailed: false };
    const segments = await Promise.allSettled(
      Array.from({ length: count }, (_, segment) =>
        this._fillSegment(table, collection, { segment, count }, run),
      ),
    );
    const failed = segments.find((s) => s.status === 'rejected');
    if (failed !== undefined) {
      throw failed.reason;
    }
  }

  /**
   * Fills the table for an index that has settled. A fill that has not begun yet takes the index
   * along; one under way does not (it may have passed a document written before the index had
   * settled), so the index waits for the next one, with every other that settles meanwhile.
   *
   * A fill begins once this process creates no index of the table: it then takes more of them in
   * one scan, and the last index of a list is not ready later for it. (DynamoDB Local also fails
   * the writes of a table with `InternalFailure` while it creates an index of it.)
   */
  private _fillSettled(table: string, collection: string, name: string): Promise<void> {
    const fills = this._fills.get(table) ?? {};
    this._fills.set(table, fills);
    // A second call for an index of the fill under way: it had settled when that fill began.
    if (fills.running?.names.has(name) === true) {
      return fills.running.done;
    }
    if (fills.next !== undefined) {
      fills.next.names.add(name);
      return fills.next.done;
    }
    const names = new Set([name]);
    const before = fills.running?.done.catch(() => undefined) ?? Promise.resolve();
    const batch: FillBatch = {
      names,
      done: before.then(async () => {
        for (let q = this._queues.get(table); q !== undefined; q = this._queues.get(table)) {
          await q.catch(() => undefined);
        }
        fills.running = batch;
        fills.next = undefined;
        try {
          // Another process, or the fill before this one, may have filled them.
          const ready = await this._ready(table);
          const missing = [...names].filter((n) => !ready.has(n));
          if (missing.length > 0) {
            await this.fill(table, collection);
            await this._mark(table, 'ADD', missing);
          }
        } finally {
          fills.running = undefined;
          // `next` may have been set while this one ran.
          if ((fills.next as FillBatch | undefined) === undefined) {
            this._fills.delete(table);
          }
        }
      }),
    };
    fills.next = batch;
    return batch.done;
  }

  /** One segment of a fill: its pages one after the other, its items one after the other. */
  private async _fillSegment(
    table: string,
    collection: string,
    part: { readonly segment: number; readonly count: number },
    run: { isFailed: boolean },
  ): Promise<void> {
    const { client } = this._host.connected;
    const { lib } = dynamodbSdk.get();
    // `refreshMs` of 0 reads the indexes on every write; a fill reads them every 50 ms then.
    const renewMs = Math.max(this._times().refreshMs, MIN_WRITE_GRACE_MS / 2);
    let start: Record<string, unknown> | undefined;
    try {
      let state = await this.of(table);
      do {
        const page = await this._send('ensureIndex', () =>
          client.send(
            new lib.ScanCommand({
              TableName: table,
              ConsistentRead: true,
              Segment: part.segment,
              TotalSegments: part.count,
              FilterExpression: 'attribute_exists(#v)',
              ExpressionAttributeNames: { '#v': BODY },
              ...(start === undefined ? {} : { ExclusiveStartKey: start }),
            }),
          ),
        );
        for (const item of (page.Items ?? []) as RawItem[]) {
          if (run.isFailed) {
            return;
          }
          // As fresh as a writer's: a fill that kept the indexes of its beginning would take the
          // copies of one made meanwhile away again.
          if (performance.now() - state.readAt >= renewMs) {
            state = await this.of(table);
          }
          if (await this._fillItem(table, collection, item, state.paths)) {
            await this.catchUp(table, collection, state, [item.pk]);
          }
        }
        start = page.LastEvaluatedKey;
      } while (start !== undefined && !run.isFailed);
    } catch (e) {
      run.isFailed = true;
      throw e;
    }
  }

  /**
   * @throws {DeveloperError} `leyyo.document.dynamodb.invalid-fill-segments`.
   */
  private _segmentCount(collection: string): number {
    const count = this._times().fillSegmentCount;
    if (
      Number.isInteger(count) &&
      count >= 1 &&
      count <= DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT
    ) {
      return count;
    }
    throw new DeveloperError(
      'leyyo.document.dynamodb.invalid-fill-segments',
      `The DynamoDB store "${this._host.name}" cannot fill the indexes of the collection "${collection}" in ${String(count)} segments`,
      {
        connection: this._host.name,
        driver: this._host.tech,
        collection,
        option: 'indexFillSegmentCount',
        value: count,
        hint: `A fill scans the table in parallel segments, each with its own requests; indexFillSegmentCount is a whole number from 1 (one scan) to ${String(DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT)}.`,
        fix: `Set indexFillSegmentCount (DOCUMENT_DYNAMODB_INDEX_FILL_SEGMENT_COUNT) to a whole number from 1 to ${String(DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT)}, or leave it out for the default.`,
      },
    );
  }

  /**
   * Creates the index unless it exists and waits until it is active.
   * @returns When this process first saw it, or `undefined` when it is filled already.
   */
  private async _make(
    table: string,
    collection: string,
    index: DocumentIndex,
  ): Promise<number | undefined> {
    const [hash = '', range] = index.fields;
    this._check(collection, index, hash, range);
    const key = [hash, ...(range === undefined ? [] : [range])].map((p) =>
      dynamoIndexKey.attribute(p),
    );
    this._segmentCount(collection);
    const { waitMs } = this._times();
    const seenKey = `${table}\n${index.name}`;
    const startedAt = Date.now();
    let status: string | undefined;
    let isUnmarked = false;
    for (let delay = FIRST_POLL_MS; ; delay = Math.min(delay * 2, MAX_POLL_MS)) {
      const described = await this._describe(table);
      const found = described?.GlobalSecondaryIndexes?.find((g) => g.IndexName === index.name);
      if (found === undefined) {
        // An index deleted by hand is still named in the marker: made again, it would be used
        // before it is filled.
        if (!isUnmarked && described !== undefined && (await this._ready(table)).has(index.name)) {
          await this._mark(table, 'DELETE', [index.name]);
        }
        isUnmarked = true;
        await this._create(table, described, index.name, key);
      } else {
        const existing = (['HASH', 'RANGE'] as const).flatMap(
          (type) => found.KeySchema?.find((k) => k.KeyType === type)?.AttributeName ?? [],
        );
        if (existing.join('\n') !== key.join('\n')) {
          throw this._differs(collection, index, existing);
        }
        // Taken after the answer: the index existed by then, so every state read before it was
        // made is older than this.
        if (!this._seen.has(seenKey)) {
          this._seen.set(seenKey, performance.now());
        }
        status = found.IndexStatus;
        if (status === 'ACTIVE') {
          break;
        }
      }
      if (waitMs > 0 && Date.now() - startedAt >= waitMs) {
        throw new DocumentTimeoutError({
          connection: this._host.name,
          driver: this._host.tech,
          collection,
          op: 'ensureIndex',
          index: index.name,
          status: status ?? 'waiting for the table',
          waitedMs: Date.now() - startedAt,
        });
      }
      await sleep(delay);
    }
    const isReady = (await this._ready(table)).has(index.name);
    return isReady ? undefined : (this._seen.get(seenKey) ?? performance.now());
  }

  /**
   * @throws {DeveloperError} `leyyo.document.dynamodb.invalid-index`.
   */
  private _check(
    collection: string,
    index: DocumentIndex,
    hash: string,
    range: string | undefined,
  ): void {
    const isNamed = index.name.length >= MIN_INDEX_NAME;
    const long = [hash, range ?? ''].find((p) => !dynamoIndexKey.isIndexable(p));
    if (isNamed && long === undefined) {
      return;
    }
    throw new DeveloperError(
      'leyyo.document.dynamodb.invalid-index',
      `DynamoDB cannot make the index "${index.name}" of the collection "${collection}"`,
      {
        connection: this._host.name,
        driver: this._host.tech,
        collection,
        name: index.name,
        fields: index.fields,
        hint: isNamed
          ? 'The key attribute of an index is named "ix." and the path, and DynamoDB takes at most 255 bytes for the name of a key attribute.'
          : 'DynamoDB takes index names of 3 to 255 characters.',
        fix: isNamed
          ? `Index a shorter path than "${long ?? ''}".`
          : "Give the index a longer name, e.g. 'ix_orders_status'.",
      },
    );
  }

  private _differs(
    collection: string,
    index: DocumentIndex,
    existing: readonly string[],
  ): DeveloperError {
    return new DeveloperError(
      'leyyo.document.dynamodb.index-differs',
      `The index "${index.name}" of the collection "${collection}" exists with another key`,
      {
        connection: this._host.name,
        driver: this._host.tech,
        collection,
        name: index.name,
        fields: index.fields,
        existing,
        hint: 'DynamoDB cannot change the key of a global secondary index; the index of this name was made for other fields (the first field is its partition key, the second its sort key), or by other code.',
        fix: 'Give the changed index a new name (and delete the old one in DynamoDB once nothing queries it), or ask for the fields the existing one has.',
      },
    );
  }

  /** The table, or `undefined` when it does not exist. */
  private async _describe(table: string): Promise<TableDescription | undefined> {
    const { raw } = this._host.connected;
    const { client } = dynamodbSdk.get();
    try {
      return (await raw.send(new client.DescribeTableCommand({ TableName: table }))).Table;
    } catch (e) {
      if (e instanceof Error && e.name === 'ResourceNotFoundException') {
        return undefined;
      }
      throw this._host.mapError(e, 'describeTable');
    }
  }

  /**
   * Asks for the index, in the billing mode of the table: none on demand, the table's own read
   * and write capacity when it is provisioned. A busy table is asked again by the caller's loop.
   */
  private async _create(
    table: string,
    described: TableDescription | undefined,
    name: string,
    key: readonly string[],
  ): Promise<void> {
    const { raw } = this._host.connected;
    const { client } = dynamodbSdk.get();
    const capacity = described?.ProvisionedThroughput;
    const isProvisioned =
      described?.BillingModeSummary?.BillingMode !== 'PAY_PER_REQUEST' &&
      (capacity?.ReadCapacityUnits ?? 0) > 0;
    try {
      await raw.send(
        new client.UpdateTableCommand({
          TableName: table,
          AttributeDefinitions: key.map((a) => ({ AttributeName: a, AttributeType: 'S' })),
          GlobalSecondaryIndexUpdates: [
            {
              Create: {
                ...this._definition(name, key),
                ...(isProvisioned
                  ? {
                      ProvisionedThroughput: {
                        ReadCapacityUnits: capacity?.ReadCapacityUnits,
                        WriteCapacityUnits: capacity?.WriteCapacityUnits,
                      },
                    }
                  : {}),
              },
            },
          ],
        }),
      );
    } catch (e) {
      if (!(e instanceof Error && BUSY_TABLE.has(e.name))) {
        throw this._host.mapError(e, 'ensureIndex');
      }
    }
  }

  /** An index as DynamoDB takes it: its key attributes and a full projection. */
  private _definition(name: string, key: readonly string[]): GlobalSecondaryIndex {
    return {
      IndexName: name,
      KeySchema: key.map((a, at) => ({ AttributeName: a, KeyType: at === 0 ? 'HASH' : 'RANGE' })),
      Projection: { ProjectionType: 'ALL' },
    };
  }

  private async _load(table: string, readAt: number): Promise<DynamoTableState> {
    const described = await this._describe(table);
    const own = (described?.GlobalSecondaryIndexes ?? []).flatMap((g) => {
      const pathOf = (type: string): string | undefined => {
        const attribute = g.KeySchema?.find((k) => k.KeyType === type)?.AttributeName;
        return attribute === undefined ? undefined : dynamoIndexKey.pathOf(attribute);
      };
      const hash = pathOf('HASH');
      const range = pathOf('RANGE');
      const hasRange = g.KeySchema?.some((k) => k.KeyType === 'RANGE') === true;
      // An index on other attributes is not the driver's: its items are not what queries read.
      if (g.IndexName === undefined || hash === undefined || (hasRange && range === undefined)) {
        return [];
      }
      const index: DynamoIndex = {
        name: g.IndexName,
        hash,
        ...(range === undefined ? {} : { range }),
      };
      return [{ index, isActive: g.IndexStatus === 'ACTIVE' }];
    });
    if (own.length === 0) {
      return { paths: [], usable: [], readAt };
    }
    const ready = await this._ready(table);
    return {
      paths: [...new Set(own.flatMap((o) => [o.index.hash, o.index.range ?? o.index.hash]))],
      usable: own.filter((o) => o.isActive && ready.has(o.index.name)).map((o) => o.index),
      readAt,
    };
  }

  /** The names of the filled indexes: the `ready` set of the marker item. */
  private async _ready(table: string): Promise<ReadonlySet<string>> {
    const { client } = this._host.connected;
    const found = await this._send('describeTable', () =>
      client.send(
        new (dynamodbSdk.get().lib.GetCommand)({
          TableName: table,
          Key: { pk: INDEX_MARKER },
          ConsistentRead: true,
        }),
      ),
    );
    const ready: unknown = found.Item?.['ready'];
    return ready instanceof Set ? (ready as Set<string>) : new Set();
  }

  /** Adds names to the marker item of the table, or takes them out. */
  private async _mark(
    table: string,
    action: 'ADD' | 'DELETE',
    names: readonly string[],
  ): Promise<void> {
    const { client } = this._host.connected;
    await this._send('ensureIndex', () =>
      client.send(
        new (dynamodbSdk.get().lib.UpdateCommand)({
          TableName: table,
          Key: { pk: INDEX_MARKER },
          UpdateExpression: `${action} #r :n`,
          ExpressionAttributeNames: { '#r': 'ready' },
          ExpressionAttributeValues: { ':n': new Set(names) },
        }),
      ),
    );
  }

  /** An item as it is now, or `undefined` when it is gone. */
  private async _read(table: string, key: string): Promise<RawItem | undefined> {
    const { client } = this._host.connected;
    const found = await this._send('ensureIndex', () =>
      client.send(
        new (dynamodbSdk.get().lib.GetCommand)({
          TableName: table,
          Key: { pk: key },
          ConsistentRead: true,
        }),
      ),
    );
    return found.Item as RawItem | undefined;
  }

  /**
   * Writes the copies of one item when they differ, under its CAS; reads it again when it changed.
   * @returns Whether it wrote.
   */
  private async _fillItem(
    table: string,
    collection: string,
    item: RawItem | undefined,
    paths: readonly string[],
  ): Promise<boolean> {
    const { client } = this._host.connected;
    const { lib } = dynamodbSdk.get();
    let current: RawItem | undefined = item;
    for (let attempt = 1; current !== undefined; attempt++) {
      const now: RawItem = current;
      const expected = dynamoIndexKey.copies(now[BODY] as DocumentValue, paths);
      const stale = Object.keys(now).filter(
        (a) => dynamoIndexKey.pathOf(a) !== undefined && !Object.hasOwn(expected, a),
      );
      const changed = Object.entries(expected).filter(([a, copy]) => now[a] !== copy);
      if (stale.length === 0 && changed.length === 0) {
        return false;
      }
      const names: Record<string, string> = {};
      const values: Record<string, unknown> = { ':cas': now.cas };
      const sets = changed.map(([a, copy], at) => {
        names[`#s${String(at)}`] = a;
        values[`:s${String(at)}`] = copy;
        return `#s${String(at)} = :s${String(at)}`;
      });
      const removes = stale.map((a, at) => {
        names[`#r${String(at)}`] = a;
        return `#r${String(at)}`;
      });
      try {
        await client.send(
          new lib.UpdateCommand({
            TableName: table,
            Key: { pk: now.pk },
            UpdateExpression: [
              sets.length === 0 ? '' : `SET ${sets.join(', ')}`,
              removes.length === 0 ? '' : `REMOVE ${removes.join(', ')}`,
            ]
              .filter((part) => part !== '')
              .join(' '),
            ConditionExpression: 'cas = :cas',
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          }),
        );
        return true;
      } catch (e) {
        if (!(e instanceof Error && e.name === 'ConditionalCheckFailedException')) {
          throw this._host.mapError(e, 'ensureIndex');
        }
        if (attempt >= MAX_FILL_TRIES) {
          throw new DocumentConflictError({
            connection: this._host.name,
            driver: this._host.tech,
            collection,
            op: 'ensureIndex',
            key: now.pk,
          });
        }
      }
      // Rewritten or removed in between: a writer that knows the index wrote the copies itself.
      current = await this._read(table, now.pk);
    }
    return false;
  }

  private async _send<T>(op: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw this._host.mapError(e, op);
    }
  }
}

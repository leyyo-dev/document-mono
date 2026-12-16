import { DeveloperError, logger } from '@leyyo/core';
import { DocumentChangedError } from './errors/document-changed.error.ts';
import { DocumentMissingError } from './errors/document-missing.error.ts';
import { DocumentScanLimitError } from './errors/document-scan-limit.error.ts';
import { documentCalls } from './calls.ts';
import { documentMatcher } from './matcher.ts';
import { documentPatcher } from './patcher.ts';
import {
  queryCheck,
  type DocumentCondition,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentOrder,
  type DocumentQuery,
  type DocumentWhere,
} from './query.ts';
import type { DocumentBase } from './base.ts';

/** Tries of `rewritePatch` when the document changes in between. */
const MAX_PATCH_TRIES = 5;

/**
 * The most reads one `getMany` runs at once on a store that reads key by key (`readEach`), so a
 * long list of keys never opens a request or a socket per key at the same moment.
 */
export const DOCUMENT_READ_CONCURRENCY = 32;

/** The body of a document: a JSON object. */
export type DocumentValue = Record<string, unknown>;

/** A document as read: its key, its body and the CAS that guards the next write. */
export interface DocumentRecord {
  readonly key: string;
  readonly value: DocumentValue;
  /** Changes on every write; `replace`, `patch` and `remove` refuse a stale one. */
  readonly cas?: string;
}

/** Guards a write: it fails with `DocumentChangedError` when the document's CAS differs. */
export interface DocumentWriteOptions {
  readonly cas?: string;
}

/** Fields to write and to remove in one `patch`; paths are dotted. */
export interface DocumentPatch {
  readonly set?: Readonly<Record<string, unknown>>;
  readonly unset?: readonly string[];
}

/** A counter step: `delta` is added; a missing counter starts at `initial`. */
export interface DocumentIncrement {
  readonly delta?: number;
  readonly initial?: number;
}

/** A secondary index: its fields in order and, for a partial one, its conditions. */
export interface DocumentIndex {
  readonly name: string;
  readonly fields: readonly string[];
  readonly where?: readonly DocumentCondition[];
  /**
   * No two documents (that match `where`) have the same values of the fields; a document missing
   * one of them is left out. A write that breaks it fails with `DocumentExistsError`, the index
   * and its fields in its params. Only stores with `hasUniqueIndexes` take it.
   */
  readonly unique?: boolean;
  /**
   * The one field holds a list, and the index is over its elements, for `intersects` and
   * `includes`: an array index on Couchbase (`DISTINCT ARRAY v FOR v IN <field> END`), a multikey
   * index on MongoDB (a plain index of a list field is one). Firestore and Cosmos DB index the
   * elements by themselves, DynamoDB and the memory store need none, so they make nothing. Never
   * unique, never partial: one field, no `unique`, no `where`.
   */
  readonly isList?: boolean;
}

/** The conditions a store answers itself, and the rest the base checks on a scan. */
export interface DocumentSplit {
  readonly native: readonly DocumentWhere[];
  readonly rest: readonly DocumentWhere[];
}

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_KEY_BYTES = 250;
const log = logger.named('leyyo.document.DocumentCollection');
// The shapes of scans logged so far: one line per shape and process.
const announced = new Set<string>();

/**
 * A collection of a store. Drivers extend it and implement the protected methods; the public
 * methods check keys, values and queries and turn unknown failures into `DocumentStoreError`.
 * Drivers throw `DocumentExistsError`, `DocumentChangedError`, `DocumentMissingError` and
 * `DocumentUnavailableError` themselves.
 */
export abstract class DocumentCollection<N = unknown> {
  /** The name of the collection in its store; snake_case. */
  readonly name: string;
  /** The store it belongs to. */
  readonly store: DocumentBase;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  protected constructor(store: DocumentBase, name: string) {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.document.invalid-collection',
        `The collection name "${name}" of the document store "${store.name}" is not valid`,
        {
          connection: store.name,
          driver: store.tech,
          name,
          hint: 'A collection name is letters, digits and underscores, starting with a letter; it goes into queries and table names as is.',
          fix: "Use a snake_case name: store.collection('order_lines'), not 'order-lines' or '1orders'.",
        },
      );
    }
    this.store = store;
    this.name = name;
  }

  /** The collection object of the driver's library. */
  abstract get native(): N;

  /** The document of the key, or `undefined`. */
  async get(key: string): Promise<DocumentRecord | undefined> {
    this._key(key);
    return this._run(
      'get',
      () => this.readOne(key),
      (r) => r !== undefined,
    );
  }

  /** The documents of the keys, in their order; `undefined` for each missing one. */
  async getMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    keys.forEach((k) => {
      this._key(k);
    });
    if (keys.length === 0) {
      return [];
    }
    return this._run('getMany', () => this.readMany(keys));
  }

  /** Whether a document of the key exists. */
  async exists(key: string): Promise<boolean> {
    this._key(key);
    return this._run('exists', () => this.checkExists(key));
  }

  /**
   * Writes a new document; returns its CAS.
   * @throws {DocumentExistsError} When the key is taken.
   */
  async insert(key: string, value: DocumentValue): Promise<string | undefined> {
    this._key(key);
    this._value(value);
    return this._run('insert', () => this.writeNew(key, value));
  }

  /**
   * Replaces a document; returns its new CAS.
   * @throws {DocumentMissingError} When there is none.
   * @throws {DocumentChangedError} When `cas` is given and differs.
   */
  async replace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions = {},
  ): Promise<string | undefined> {
    this._key(key);
    this._value(value);
    return this._run('replace', () => this.writeReplace(key, value, options));
  }

  /** Writes a document whether or not it exists; returns its CAS. */
  async upsert(key: string, value: DocumentValue): Promise<string | undefined> {
    this._key(key);
    this._value(value);
    return this._run('upsert', () => this.writeUpsert(key, value));
  }

  /**
   * Writes and removes fields of a document; a field to remove that is missing is fine. Returns
   * the new CAS.
   * @throws {DocumentMissingError} When there is no document.
   * @throws {DocumentChangedError} When `cas` is given and differs.
   */
  async patch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions = {},
  ): Promise<string | undefined> {
    this._key(key);
    Object.keys(patch.set ?? {}).forEach((p) => queryCheck.path(p));
    (patch.unset ?? []).forEach((p) => queryCheck.path(p));
    return this._run('patch', () => this.writePatch(key, patch, options));
  }

  /**
   * Removes a document.
   * @throws {DocumentMissingError} When there is none.
   * @throws {DocumentChangedError} When `cas` is given and differs.
   */
  async remove(key: string, options: DocumentWriteOptions = {}): Promise<void> {
    this._key(key);
    await this._run('remove', () => this.writeRemove(key, options));
  }

  /**
   * Adds to a counter document atomically and returns the new value; for numeric ids.
   * @throws {DeveloperError} `leyyo.document.invalid-increment`.
   */
  async increment(key: string, step: DocumentIncrement = {}): Promise<number> {
    this._key(key);
    const delta = step.delta ?? 1;
    const initial = step.initial ?? 1;
    if (![delta, initial].every((n) => Number.isSafeInteger(n) && n >= 0) || delta === 0) {
      throw new DeveloperError(
        'leyyo.document.invalid-increment',
        `The counter step of the collection "${this.name}" is not valid`,
        {
          collection: this.name,
          delta,
          initial,
          hint: 'A counter only grows: delta is a positive integer and initial a non-negative one, both safe integers.',
          fix: 'Call increment(key, { delta: 1, initial: 1 }), or leave them out for 1 and 1.',
        },
      );
    }
    return this._run('increment', () => this.writeIncrement(key, delta, initial));
  }

  /** The documents that match the query. */
  async find(query: DocumentQuery = {}): Promise<DocumentRecord[]> {
    queryCheck.query(query);
    const { native, rest } = this.splitWhere(query.where ?? []);
    const orderBy = query.orderBy ?? [];
    const select = query.select;
    // A driver may project in the store; the base projects again, so every store answers alike.
    const projected = (records: DocumentRecord[]): DocumentRecord[] =>
      select === undefined
        ? records
        : records.map((r) => ({ ...r, value: documentMatcher.project(r.value, select) }));
    if (rest.length === 0 && (this.canOrder?.(orderBy, native) ?? true)) {
      return this._run('find', async () =>
        projected(await this.readQuery({ ...query, where: native })),
      );
    }
    return this._run('find', async () => {
      const found = await this._scan('find', native, rest, query.isConsistent === true, orderBy);
      // The key breaks ties, so pages of one order never overlap or skip a document.
      found.sort(
        (a, b) =>
          documentMatcher.compare(a.value, b.value, orderBy) ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
      return projected(documentMatcher.window(found, query.offset, query.limit));
    });
  }

  /** How many documents match the conditions. */
  async count(
    where: readonly DocumentWhere[] = [],
    options: Pick<DocumentQuery, 'isConsistent'> = {},
  ): Promise<number> {
    queryCheck.query({ where });
    const isConsistent = options.isConsistent === true;
    const { native, rest } = this.splitWhere(where);
    if (rest.length === 0) {
      return this._run('count', () => this.readCount(native, isConsistent));
    }
    return this._run(
      'count',
      async () => (await this._scan('count', native, rest, isConsistent)).length,
    );
  }

  /**
   * The groups of the documents that match: their keys, their values and how many there are.
   * @throws {DeveloperError} `leyyo.document.invalid-group` and the errors of `find`'s checks.
   */
  async aggregate(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    queryCheck.group(query);
    const { native, rest } = this.splitWhere(query.where ?? []);
    if (rest.length === 0 && (this.canGroup?.(query) ?? true)) {
      return this._run('aggregate', () => this.readGroups({ ...query, where: native }));
    }
    return this._run('aggregate', async () => {
      const found = await this._scan('aggregate', native, rest, query.isConsistent === true);
      return documentMatcher.group(
        found.map((r) => r.value),
        query,
      );
    });
  }

  /**
   * Creates the collection (a table, a container, a collection of a scope) unless it exists, and
   * waits until it takes writes; run by a command, never on connect. A store whose collections
   * appear on the first write does nothing.
   */
  async ensureCollection(): Promise<void> {
    await this._run('ensureCollection', () => this.writeCollection());
  }

  /**
   * Creates the index unless it exists; run by a command, never on connect.
   * @throws {DeveloperError} `leyyo.document.invalid-index`, `leyyo.document.invalid-list-index`,
   * `leyyo.document.no-unique-indexes`.
   * @throws {DocumentExistsError} When a unique index finds documents that break it.
   */
  async ensureIndex(index: DocumentIndex): Promise<void> {
    if (!NAME.test(index.name) || index.fields.length === 0) {
      throw new DeveloperError(
        'leyyo.document.invalid-index',
        `The index "${index.name}" of the collection "${this.name}" is not valid`,
        {
          collection: this.name,
          name: index.name,
          hint: 'An index name is letters, digits and underscores, starting with a letter, and an index covers at least one field.',
          fix: "Call ensureIndex({ name: 'ix_orders_status', fields: ['status'] }).",
        },
      );
    }
    index.fields.forEach((f) => queryCheck.path(f));
    queryCheck.query({ where: index.where ?? [] });
    if (
      index.isList === true &&
      (index.fields.length !== 1 || index.unique === true || (index.where ?? []).length > 0)
    ) {
      throw new DeveloperError(
        'leyyo.document.invalid-list-index',
        `The list index "${index.name}" of the collection "${this.name}" has one field, is not unique and has no conditions`,
        {
          collection: this.name,
          name: index.name,
          fields: index.fields,
          hint: 'An index over the elements of a list takes one list field; stores index no other fields, no uniqueness and no conditions with it.',
          fix: "Give the list field alone: ensureIndex({ name: 'ix_items_tags', fields: ['tags'], isList: true }).",
        },
      );
    }
    if (index.unique === true && !this.store.capabilities.hasUniqueIndexes) {
      throw new DeveloperError(
        'leyyo.document.no-unique-indexes',
        `The document store "${this.store.name}" (${this.store.tech}) enforces no unique indexes`,
        {
          connection: this.store.name,
          driver: this.store.tech,
          name: index.name,
          hint: 'A unique index is created only where the store enforces it (capabilities.hasUniqueIndexes); elsewhere it would promise what nobody checks.',
          fix: 'Check store.capabilities.hasUniqueIndexes first, and elsewhere keep the value unique by using it as the key (insert fails when it is taken) or a document per value.',
        },
      );
    }
    await this._run('ensureIndex', () => this.writeIndex(index));
  }

  /**
   * Splits checked conditions into what the store answers exactly (`native`) and the rest, which
   * the base checks on a scan. `native` may hold looser conditions standing for some of the rest,
   * as long as they find at least its documents. All native by default.
   */
  protected splitWhere(where: readonly DocumentWhere[]): DocumentSplit {
    return { native: where, rest: [] };
  }

  /**
   * Whether the store sorts and windows a query of this order itself, given the native
   * conditions it runs with; true when left out.
   */
  protected canOrder?(orderBy: readonly DocumentOrder[], native: readonly DocumentWhere[]): boolean;

  /** Whether the store runs this query of groups itself; true when left out. */
  protected canGroup?(query: DocumentGroupQuery): boolean;

  /**
   * The documents that match the native conditions, unordered; the base reads it when the store
   * cannot answer a query, at most `store.scanLimit` documents. A driver that returns no rest and
   * orders and groups everything needs none.
   */
  protected scan?(
    native: readonly DocumentWhere[],
    isConsistent: boolean,
  ): AsyncIterable<DocumentRecord>;

  /** Creates the collection unless it exists; nothing by default (made on the first write). */
  protected writeCollection(): Promise<void> {
    return Promise.resolve();
  }

  /** Reads a document. */
  protected abstract readOne(key: string): Promise<DocumentRecord | undefined>;
  /** Reads documents in the order of the keys. */
  protected abstract readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]>;

  /**
   * Reads the keys one by one with `read`, at most `concurrency` at once
   * (`DOCUMENT_READ_CONCURRENCY` by default), and answers in the order of the keys; for drivers
   * whose store has no read of many keys. The first failure fails the whole read; reads already
   * running end on their own, none starts after it.
   */
  protected async readEach<T>(
    keys: readonly string[],
    read: (key: string) => Promise<T>,
    concurrency = DOCUMENT_READ_CONCURRENCY,
  ): Promise<T[]> {
    const results = new Array<T>(keys.length);
    let next = 0;
    let isFailed = false;
    const worker = async (): Promise<void> => {
      for (let key = keys[next]; !isFailed && key !== undefined; key = keys[next]) {
        const index = next++;
        try {
          results[index] = await read(key);
        } catch (e) {
          isFailed = true;
          throw e;
        }
      }
    };
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, keys.length)) }, () =>
      worker(),
    );
    await Promise.all(workers);
    return results;
  }
  /** Checks a key. */
  protected abstract checkExists(key: string): Promise<boolean>;
  /** Inserts; throws `DocumentExistsError`. */
  protected abstract writeNew(key: string, value: DocumentValue): Promise<string | undefined>;
  /** Replaces; throws `DocumentMissingError` and `DocumentChangedError`. */
  protected abstract writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined>;
  /** Upserts. */
  protected abstract writeUpsert(key: string, value: DocumentValue): Promise<string | undefined>;
  /** Patches; throws `DocumentMissingError` and `DocumentChangedError`. */
  protected abstract writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined>;
  /**
   * A patch for a store that cannot patch on the server: reads the document, applies the patch in
   * memory (`documentPatcher`) and writes it back with `write`, guarded by the CAS it read. When
   * the document changed in between, it reads again, up to 5 times, unless the caller gave a CAS.
   * @param key the document's key.
   * @param patch the paths to set and unset.
   * @param options the CAS the caller gave, if any.
   * @param write writes the whole body when the document's CAS is still `cas`; throws
   * `DocumentChangedError` otherwise.
   * @throws {DocumentMissingError} When there is no document.
   * @throws {DocumentChangedError} When the CAS differs.
   */
  protected async rewritePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
    write: (value: DocumentValue, cas: string) => Promise<string | undefined>,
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
        return await write(documentPatcher.apply(found.value, patch), found.cas ?? '');
      } catch (e) {
        // Changed in between: read again, unless the caller gave the CAS.
        if (
          !(e instanceof DocumentChangedError) ||
          options.cas !== undefined ||
          attempt >= MAX_PATCH_TRIES
        ) {
          throw e;
        }
      }
    }
  }

  /** Removes; throws `DocumentMissingError` and `DocumentChangedError`. */
  protected abstract writeRemove(key: string, options: DocumentWriteOptions): Promise<void>;
  /** Increments a counter. */
  protected abstract writeIncrement(key: string, delta: number, initial: number): Promise<number>;
  /** Runs a checked query. */
  protected abstract readQuery(query: DocumentQuery): Promise<DocumentRecord[]>;
  /** Counts with checked conditions. */
  protected abstract readCount(
    where: readonly DocumentWhere[],
    isConsistent: boolean,
  ): Promise<number>;
  /** Groups with a checked query. */
  protected abstract readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult>;
  /** Creates a checked index unless it exists. */
  protected abstract writeIndex(index: DocumentIndex): Promise<void>;

  private _key(key: string): void {
    if (key === '' || Buffer.byteLength(key) > MAX_KEY_BYTES) {
      throw new DeveloperError(
        'leyyo.document.invalid-key',
        `A document key of the collection "${this.name}" is empty or longer than ${String(MAX_KEY_BYTES)} bytes`,
        {
          collection: this.name,
          // A key may be personal data (an email as a key): kept only where logs mask it.
          $sensitive: { key },
          hint: `Every store takes keys of 1 to ${String(MAX_KEY_BYTES)} bytes (UTF-8); a longer one would fail in some drivers only.`,
          fix: 'Give a key that is not empty and short, e.g. an id instead of a whole text; hash a long natural key.',
        },
      );
    }
  }

  private _value(value: DocumentValue): void {
    // `typeof null` is 'object' too; null has no fields either.
    if (typeof value !== 'object' || (value as unknown) === null || Array.isArray(value)) {
      throw new DeveloperError(
        'leyyo.document.invalid-value',
        `A document of the collection "${this.name}" is not a JSON object`,
        {
          collection: this.name,
          hint: 'Every store keeps a document as a JSON object; arrays and plain values have no fields to query.',
          fix: 'Wrap the value in an object: insert(key, { items: [...] }) instead of insert(key, [...]).',
        },
      );
    }
  }

  /**
   * The documents of the scan that match the rest.
   * @throws {DocumentScanLimitError} When it reads more than the store's scan limit.
   * @throws {DeveloperError} `leyyo.document.no-scan` when the driver has no scan.
   */
  private async _scan(
    op: string,
    native: readonly DocumentWhere[],
    rest: readonly DocumentWhere[],
    isConsistent: boolean,
    orderBy: readonly DocumentOrder[] = [],
  ): Promise<DocumentRecord[]> {
    const limit = this.store.scanLimit;
    const params = {
      connection: this.store.name,
      driver: this.store.tech,
      collection: this.name,
      op,
      limit,
    };
    if (limit === 0) {
      throw new DocumentScanLimitError(params);
    }
    if (this.scan === undefined) {
      throw new DeveloperError(
        'leyyo.document.no-scan',
        `The ${this.store.tech} driver left a query of the collection "${this.name}" to the base but cannot scan it`,
        {
          connection: this.store.name,
          driver: this.store.tech,
          collection: this.name,
          op,
          hint: 'A driver that leaves conditions to the base must give scan(); this is an internal mistake of the driver, not of the application.',
          fix: 'This is a bug of leyyo; report it with the stack.',
        },
      );
    }
    this._announce(op, rest, orderBy);
    const found: DocumentRecord[] = [];
    let read = 0;
    for await (const record of this.scan(native, isConsistent)) {
      if (++read > limit) {
        throw new DocumentScanLimitError(params);
      }
      if (documentMatcher.matches(record.value, rest)) {
        found.push(record);
      }
    }
    return found;
  }

  /** The shape of a part of the conditions in the scan log: its paths and operators, no values. */
  private _shape(part: DocumentWhere): string {
    if ('or' in part) {
      return `or(${part.or.map((b) => b.map((w) => this._shape(w)).join('&')).join('|')})`;
    }
    return 'any' in part ? `any:${part.any}` : `${part.path}:${part.op}`;
  }

  /** Logs the first scan of each shape, so a developer sees which queries the store cannot run. */
  private _announce(
    op: string,
    rest: readonly DocumentWhere[],
    orderBy: readonly DocumentOrder[],
  ): void {
    const ops = rest.map((w) => this._shape(w));
    const order = orderBy.map((o) => o.path);
    const shape = JSON.stringify([this.store.name, this.name, op, ops, order]);
    if (announced.has(shape)) {
      return;
    }
    announced.add(shape);
    log.info('the store cannot run this query; the base scans', {
      store: this.store.name,
      driver: this.store.tech,
      collection: this.name,
      op,
      rest: ops,
      orderBy: order,
    });
  }

  /**
   * Runs a call and measures it on `documentMetrics`; `isFound` tells a read that found nothing,
   * which counts as `not-found`.
   */
  private _run<T>(op: string, call: () => Promise<T>, isFound?: (value: T) => boolean): Promise<T> {
    return documentCalls.run(
      { store: this.store, collection: this.name },
      op,
      call,
      isFound === undefined ? {} : { isFound },
    );
  }
}

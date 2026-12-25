import { DeveloperError } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  DocumentBase,
  BufferedTransaction,
  documentMatcher,
  documentPatcher,
  type BufferedRead,
  type BufferedWrite,
  type DocumentCapabilities,
  type DocumentOpened,
  type DocumentGroupQuery,
  type DocumentIndex,
  type DocumentGroupResult,
  type DocumentOptions,
  type DocumentSettings,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentSplit,
  type DocumentWhere,
  type DocumentWriteOptions,
} from '@leyyo/document';

interface Stored {
  readonly value: DocumentValue;
  readonly cas: string;
}

type Data = Map<string, Map<string, Stored>>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The values of the fields of a unique index as one comparable string, or `undefined` when one of
 * them is missing (such a document is left out of the index).
 */
function uniqueTuple(value: DocumentValue, fields: readonly string[]): string | undefined {
  const values: unknown[] = [];
  for (const field of fields) {
    let current: unknown = value;
    for (const segment of field.split('.')) {
      if (!isObject(current) || !Object.hasOwn(current, segment)) {
        return undefined;
      }
      current = current[segment];
    }
    values.push(current);
  }
  return JSON.stringify(values);
}

const copy = (value: DocumentValue): DocumentValue => structuredClone(value);

/** The options of a memory store. */
export interface DocumentMemoryOptions extends DocumentOptions {
  /**
   * Acts like a store that answers nothing itself: every query goes through the scan path of the
   * base and transactions are buffered (`BufferedTransaction`); for the shared tests of those paths.
   */
  readonly isNarrow?: boolean | undefined;
}

/** The setup of `DocumentMemory`: `.configure({ isNarrow?, scanLimit? })`, `.attach()`. */
export class DocumentMemorySetup extends DocumentSetup<DocumentMemory, DocumentMemoryOptions> {}

/**
 * A document store in the process's memory, for tests of code that uses a document store:
 * `DocumentMemory.create().configure({}).attach()`. It has no config: `.configure(...)` takes only
 * options. Queries follow the semantics of `DocumentCondition`,
 * like the Couchbase driver; when the work of a transaction fails, its own writes are undone and
 * writes made meanwhile by others stay.
 */
export class DocumentMemory extends DocumentBase<Data> {
  /** Opens at start unless `eager: false` (or `DOCUMENT_EAGER=false`) says otherwise. */
  static override defaultEager = true;

  private readonly _data: Data = new Map();
  private readonly _counters = new Map<string, number>();
  private readonly _uniques = new Map<string, Map<string, DocumentIndex>>();
  private _isConnected = false;
  private _cas = 0;

  /** Whether the store acts as one that answers nothing itself (`isNarrow` of the options). */
  readonly isNarrow: boolean;

  /** The setup of a memory document store. */
  static create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(
      name,
      (settings, n) => new DocumentMemory(n, settings),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super('memory', name, settings);
    this.isNarrow = 'options' in settings && settings.options.isNarrow === true;
  }

  /**
   * The documents of every collection, by collection and key.
   * @throws {DeveloperError} `leyyo.document.not-open` while the store is closed, as a driver's.
   */
  get native(): Data {
    if (!this.isConnected) {
      throw new DeveloperError(
        'leyyo.document.not-open',
        `The documents of the memory store "${this.name}" exist once the store is connected`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A store opens at bootstrap when it is eager (the memory store is, unless eager: false), else on its first call; before that, and after close, native has nothing to give.',
          fix: `Await connect() of the "${this.name}" store before reading native, read it after a call, or check isConnected first.`,
        },
      );
    }
    return this._data;
  }

  /** Whether the connection is open. */
  get isConnected(): boolean {
    return this._isConnected;
  }

  /** What the store answers itself; the rest runs on the scan path of the base. */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: true, hasTransactions: true, hasDateType: false };
  }

  /** Opens the connection. */
  protected open(): Promise<DocumentOpened | undefined> {
    this._isConnected = true;
    return Promise.resolve(undefined);
  }

  /** Closes the connection. */
  protected shut(): Promise<void> {
    this._isConnected = false;
    return Promise.resolve();
  }

  /** The collection of this name. */
  collection(name: string): MemoryCollection {
    return new MemoryCollection(this, name);
  }

  /** The documents of a collection; created on first use. */
  docs(collection: string): Map<string, Stored> {
    let docs = this._data.get(collection);
    if (docs === undefined) {
      docs = new Map();
      this._data.set(collection, docs);
    }
    return docs;
  }

  /** The unique indexes of a collection, by name; created on first use. */
  uniques(collection: string): Map<string, DocumentIndex> {
    let found = this._uniques.get(collection);
    if (found === undefined) {
      found = new Map();
      this._uniques.set(collection, found);
    }
    return found;
  }

  /**
   * Checks a body about to be written under a key against the unique indexes of its collection,
   * among the documents given (the collection's by default).
   * @throws {DocumentExistsError} With the index, when another document has the same values.
   */
  checkUnique(
    collection: string,
    key: string,
    value: DocumentValue,
    docs: ReadonlyMap<string, Stored> = this.docs(collection),
  ): void {
    for (const index of this.uniques(collection).values()) {
      const where = index.where ?? [];
      const tuple = uniqueTuple(value, index.fields);
      if (tuple === undefined || !documentMatcher.matches(value, where)) {
        continue;
      }
      for (const [other, d] of docs) {
        if (
          other !== key &&
          uniqueTuple(d.value, index.fields) === tuple &&
          documentMatcher.matches(d.value, where)
        ) {
          throw new DocumentExistsError({
            key,
            collection,
            index: index.name,
            fields: [...index.fields],
          });
        }
      }
    }
  }

  /** A new CAS. */
  nextCas(): string {
    this._cas++;
    return String(this._cas);
  }

  /** Adds to a counter of a collection. */
  increment(key: string, delta: number, initial: number): number {
    const current = this._counters.get(key);
    const next = current === undefined ? initial : current + delta;
    this._counters.set(key, next);
    return next;
  }

  protected sendPing(): Promise<void> {
    return Promise.resolve();
  }

  protected async runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    if (this.isNarrow) {
      const tx = new BufferedTransaction((collection, key) => collection.get(key));
      const result = await work(tx);
      this._commit(tx.writes, tx.reads);
      return result;
    }
    // What each key held before the transaction first wrote it; restored in reverse on failure.
    const undo: [Map<string, Stored>, string, Stored | undefined][] = [];
    const touched = new Set<string>();
    const remember = (collection: DocumentCollection, key: string): void => {
      const id = `${collection.name}\u0000${key}`;
      if (!touched.has(id)) {
        touched.add(id);
        const docs = this.docs(collection.name);
        undo.push([docs, key, docs.get(key)]);
      }
    };
    const tx: DocumentTransaction = {
      get: (collection, key) => collection.get(key),
      insert: async (collection, key, value) => {
        remember(collection, key);
        await collection.insert(key, value);
      },
      replace: async (collection, record, value) => {
        remember(collection, record.key);
        await collection.replace(
          record.key,
          value,
          record.cas === undefined ? {} : { cas: record.cas },
        );
      },
      remove: async (collection, record) => {
        remember(collection, record.key);
        await collection.remove(record.key, record.cas === undefined ? {} : { cas: record.cas });
      },
    };
    try {
      return await work(tx);
    } catch (e) {
      for (const [docs, key, before] of undo.reverse()) {
        if (before === undefined) {
          docs.delete(key);
        } else {
          docs.set(key, before);
        }
      }
      throw e;
    }
  }

  /**
   * Commits buffered writes: every precondition first, then every write, so all or none happen.
   * @throws {DocumentExistsError} For an insert of an existing key.
   * @throws {DocumentChangedError} For a document changed or removed since it was read.
   */
  private _commit(writes: readonly BufferedWrite[], reads: readonly BufferedRead[]): void {
    const at = (collection: DocumentCollection, key: string): Stored | undefined =>
      this.docs(collection.name).get(key);
    for (const read of reads) {
      const found = at(read.collection, read.key);
      if (
        (found !== undefined) !== read.isFound ||
        (found !== undefined && found.cas !== read.cas)
      ) {
        throw new DocumentChangedError({ key: read.key, collection: read.collection.name });
      }
    }
    for (const write of writes) {
      const found = at(write.collection, write.key);
      const params = { key: write.key, collection: write.collection.name };
      if (write.op === 'insert' && found !== undefined) {
        throw new DocumentExistsError(params);
      }
      if (write.op !== 'insert' && (found === undefined || found.cas !== write.cas)) {
        throw new DocumentChangedError(params);
      }
    }
    // The unique indexes hold on the state the writes leave.
    const after = new Map<string, Map<string, Stored>>();
    for (const write of writes) {
      const name = write.collection.name;
      const docs = after.get(name) ?? new Map(this.docs(name));
      after.set(name, docs);
      if (write.op === 'remove') {
        docs.delete(write.key);
      } else {
        docs.set(write.key, { value: write.value ?? {}, cas: '' });
      }
    }
    for (const write of writes) {
      if (write.op !== 'remove') {
        const name = write.collection.name;
        this.checkUnique(name, write.key, write.value ?? {}, after.get(name));
      }
    }
    for (const write of writes) {
      const docs = this.docs(write.collection.name);
      if (write.op === 'remove') {
        docs.delete(write.key);
      } else {
        docs.set(write.key, { value: copy(write.value ?? {}), cas: this.nextCas() });
      }
    }
  }
}

/** A collection of `DocumentMemory`. */
export class MemoryCollection extends DocumentCollection<Map<string, Stored>> {
  private readonly _store: DocumentMemory;

  /** Takes the store and the name. */
  constructor(store: DocumentMemory, name: string) {
    super(store, name);
    this._store = store;
  }

  /** The documents of the collection, by key. */
  get native(): Map<string, Stored> {
    return this._store.docs(this.name);
  }

  protected readOne(key: string): Promise<DocumentRecord | undefined> {
    const found = this.native.get(key);
    return Promise.resolve(
      found === undefined ? undefined : { key, value: copy(found.value), cas: found.cas },
    );
  }

  protected async readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]> {
    return Promise.all(keys.map((k) => this.readOne(k)));
  }

  protected checkExists(key: string): Promise<boolean> {
    return Promise.resolve(this.native.has(key));
  }

  protected writeNew(key: string, value: DocumentValue): Promise<string | undefined> {
    if (this.native.has(key)) {
      throw new DocumentExistsError({ key, collection: this.name });
    }
    return Promise.resolve(this._write(key, value));
  }

  protected writeReplace(
    key: string,
    value: DocumentValue,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    this._existing(key, options);
    return Promise.resolve(this._write(key, value));
  }

  protected writeUpsert(key: string, value: DocumentValue): Promise<string | undefined> {
    return Promise.resolve(this._write(key, value));
  }

  protected writePatch(
    key: string,
    patch: DocumentPatch,
    options: DocumentWriteOptions,
  ): Promise<string | undefined> {
    const value = documentPatcher.apply(this._existing(key, options).value, patch);
    return Promise.resolve(this._write(key, value));
  }

  protected writeRemove(key: string, options: DocumentWriteOptions): Promise<void> {
    this._existing(key, options);
    this.native.delete(key);
    return Promise.resolve();
  }

  protected writeIncrement(key: string, delta: number, initial: number): Promise<number> {
    return Promise.resolve(this._store.increment(`${this.name}/${key}`, delta, initial));
  }

  protected readQuery(query: DocumentQuery): Promise<DocumentRecord[]> {
    const where = query.where ?? [];
    const found = [...this.native]
      .filter(([, d]) => documentMatcher.matches(d.value, where))
      // The key breaks ties, in the direction of the last term, as in every store.
      .sort(
        ([ka, a], [kb, b]) =>
          documentMatcher.compare(a.value, b.value, query.orderBy ?? []) ||
          documentMatcher.compareKeys(ka, kb, query.orderBy ?? []),
      );
    // A keyset page: the documents strictly after the place, in the same order.
    const { after } = query;
    const kept =
      after === undefined
        ? found
        : found.filter(([key, d]) => {
            const order = documentMatcher.comparePlace(d.value, after, query.orderBy ?? []);
            return (
              order > 0 ||
              (order === 0 && documentMatcher.compareKeys(key, after.key, query.orderBy ?? []) > 0)
            );
          });
    return Promise.resolve(
      documentMatcher
        .window(kept, query.offset, query.limit)
        .map(([key, d]) => ({ key, value: copy(d.value), cas: d.cas })),
    );
  }

  protected readCount(where: readonly DocumentWhere[]): Promise<number> {
    return Promise.resolve(
      [...this.native.values()].filter((d) => documentMatcher.matches(d.value, where)).length,
    );
  }

  protected readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    const where = query.where ?? [];
    const values = [...this.native.values()]
      .map((d) => d.value)
      .filter((d) => documentMatcher.matches(d, where));
    return Promise.resolve(documentMatcher.group(values, query));
  }

  /** A narrow store answers nothing itself: every condition is left to the base. */
  protected override splitWhere(where: readonly DocumentWhere[]): DocumentSplit {
    return this._store.isNarrow ? { native: [], rest: where } : { native: where, rest: [] };
  }

  protected override canOrder(): boolean {
    return !this._store.isNarrow;
  }

  /** The place is compared before the window, in the order of `readQuery`. */
  protected override canSeek(): boolean {
    return true;
  }

  protected override canGroup(): boolean {
    return !this._store.isNarrow;
  }

  /**
   * Every document, as a driver's scan of no native conditions gives them.
   * @yields {DocumentRecord} Each document with its key and CAS.
   */
  protected override async *scan(): AsyncIterable<DocumentRecord> {
    for (const [key, d] of [...this.native]) {
      await Promise.resolve();
      yield { key, value: copy(d.value), cas: d.cas };
    }
  }

  /**
   * Only unique indexes are kept, to be checked on every write; the others the memory store needs
   * not. A unique index that the documents already break is not made.
   * @throws {DocumentExistsError} With the index, for the first document that breaks it.
   */
  protected writeIndex(index: DocumentIndex): Promise<void> {
    if (index.unique !== true) {
      return Promise.resolve();
    }
    const uniques = this._store.uniques(this.name);
    if (!uniques.has(index.name)) {
      uniques.set(index.name, index);
      try {
        // The other indexes hold already, so a failure here is this one's.
        for (const [key, d] of this.native) {
          this._store.checkUnique(this.name, key, d.value);
        }
      } catch (e) {
        uniques.delete(index.name);
        throw e;
      }
    }
    return Promise.resolve();
  }

  private _existing(key: string, options: DocumentWriteOptions): Stored {
    const found = this.native.get(key);
    if (found === undefined) {
      throw new DocumentMissingError({ key, collection: this.name });
    }
    if (options.cas !== undefined && options.cas !== found.cas) {
      throw new DocumentChangedError({ key, collection: this.name });
    }
    return found;
  }

  private _write(key: string, value: DocumentValue): string {
    this._store.checkUnique(this.name, key, value);
    const cas = this._store.nextCas();
    this.native.set(key, { value: copy(value), cas });
    return cas;
  }
}

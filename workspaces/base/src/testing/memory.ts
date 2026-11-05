import {
  DocumentChangedError,
  DocumentCollection,
  DocumentExistsError,
  DocumentMissingError,
  DocumentSetup,
  DocumentStore,
  queryCheck,
  type DocumentCapabilities,
  type DocumentCondition,
  type DocumentGroup,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentOrder,
  type DocumentPatch,
  type DocumentQuery,
  type DocumentRecord,
  type DocumentTransaction,
  type DocumentValue,
  type DocumentWhere,
  type DocumentWriteOptions,
} from '@leyyo/document';

interface Stored {
  readonly value: DocumentValue;
  readonly cas: string;
}

type Data = Map<string, Map<string, Stored>>;

const MISSING = Symbol('missing');

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The value at the path, or `MISSING`. */
function valueAt(doc: DocumentValue, path: string): unknown {
  let current: unknown = doc;
  for (const segment of path.split('.')) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) {
      return MISSING;
    }
    current = current[segment];
  }
  return current;
}

/** The parent segments of a checked path and its last segment. */
function splitPath(path: string): [string[], string] {
  const at = path.lastIndexOf('.');
  return at === -1 ? [[], path] : [path.slice(0, at).split('.'), path.slice(at + 1)];
}

/** A value of a group: `count` of documents (or of those with a value), else over numbers only. */
function valueOf(
  docs: readonly DocumentValue[],
  value: { readonly fn: string; readonly path?: string },
): number | null {
  const path = value.path;
  if (value.fn === 'count') {
    return path === undefined
      ? docs.length
      : docs.filter((d) => {
          const v = valueAt(d, path);
          return v !== MISSING && v !== null;
        }).length;
  }
  const numbers = docs
    .map((d) => (path === undefined ? MISSING : valueAt(d, path)))
    .filter((v): v is number => typeof v === 'number');
  if (numbers.length === 0) {
    return null;
  }
  const sum = numbers.reduce((a, b) => a + b, 0);
  switch (value.fn) {
    case 'sum':
      return sum;
    case 'avg':
      return sum / numbers.length;
    case 'min':
      return Math.min(...numbers);
    default:
      return Math.max(...numbers);
  }
}

/** Whether a document matches a part of the conditions; the semantics of `DocumentAny` too. */
function matchesWhere(doc: DocumentValue, part: DocumentWhere): boolean {
  if (!('any' in part)) {
    return matches(doc, part);
  }
  const list = valueAt(doc, part.any);
  return (
    Array.isArray(list) &&
    list.some(
      (item: unknown) =>
        isObject(item) && part.where.every((c) => matchesWhere(item as DocumentValue, c)),
    )
  );
}

/** Whether a document matches a condition; the semantics of `DocumentCondition`. */
function matches(doc: DocumentValue, condition: DocumentCondition): boolean {
  const x = valueAt(doc, condition.path);
  const values = condition.values ?? [];
  const v = values[0];
  if (condition.op === 'null') {
    return x === null;
  }
  if (condition.op === 'not-null') {
    return x !== MISSING && x !== null;
  }
  if (condition.op === 'undefined') {
    return x === MISSING;
  }
  if (condition.op === 'not-undefined') {
    return x !== MISSING;
  }
  if (x === MISSING || x === null) {
    return false;
  }
  const sameType = typeof x === typeof v;
  const str = typeof x === 'string' ? x : undefined;
  const arr = Array.isArray(x) ? (x as unknown[]) : undefined;
  switch (condition.op) {
    case 'true':
      return x === true;
    case 'false':
      return x === false;
    case 'empty-array':
      return arr?.length === 0;
    case 'not-empty-array':
      return arr !== undefined && arr.length > 0;
    case 'eq':
      return x === v;
    case 'not-eq':
      return x !== v;
    case 'gt':
      return sameType && (x as number) > (v as number);
    case 'gte':
      return sameType && (x as number) >= (v as number);
    case 'lt':
      return sameType && (x as number) < (v as number);
    case 'lte':
      return sameType && (x as number) <= (v as number);
    case 'between':
    case 'not-between': {
      const inside = (x as number) >= (v as number) && (x as number) <= (values[1] as number);
      return sameType && (condition.op === 'between' ? inside : !inside);
    }
    case 'starts':
      return str?.startsWith(v as string) === true;
    case 'not-starts':
      return str !== undefined && !str.startsWith(v as string);
    case 'ends':
      return str?.endsWith(v as string) === true;
    case 'not-ends':
      return str !== undefined && !str.endsWith(v as string);
    case 'contains':
      return str?.includes(v as string) === true;
    case 'not-contains':
      return str !== undefined && !str.includes(v as string);
    case 'matches':
      return str !== undefined && queryCheck.pattern(v as string).test(str);
    case 'not-matches':
      return str !== undefined && !queryCheck.pattern(v as string).test(str);
    case 'in':
      return values.includes(x as string);
    case 'not-in':
      return !values.includes(x as string);
    case 'includes':
      return arr !== undefined && values.every((i) => arr.includes(i));
    case 'not-includes':
      return arr !== undefined && !values.every((i) => arr.includes(i));
    case 'intersects':
      return arr !== undefined && values.some((i) => arr.includes(i));
    case 'not-intersects':
      return arr !== undefined && !values.some((i) => arr.includes(i));
    case 'exists':
      return isObject(x) && values.every((k) => Object.hasOwn(x, k as string));
    case 'not-exists':
      return isObject(x) && !values.every((k) => Object.hasOwn(x, k as string));
    default:
      return false;
  }
}

/** The collation rank of SQL++: missing, null, false, true, numbers, strings, arrays, objects. */
function rank(x: unknown): number {
  if (x === MISSING) return 0;
  if (x === null) return 1;
  if (x === false) return 2;
  if (x === true) return 3;
  if (typeof x === 'number') return 4;
  if (typeof x === 'string') return 5;
  return Array.isArray(x) ? 6 : 7;
}

function compare(a: DocumentValue, b: DocumentValue, orders: readonly DocumentOrder[]): number {
  for (const order of orders) {
    const x = valueAt(a, order.path);
    const y = valueAt(b, order.path);
    let result = rank(x) - rank(y);
    if (result === 0 && (typeof x === 'number' || typeof x === 'string')) {
      result = x < (y as typeof x) ? -1 : x > (y as typeof x) ? 1 : 0;
    }
    if (result !== 0) {
      return order.direction === 'asc' ? result : -result;
    }
  }
  return 0;
}

const copy = (value: DocumentValue): DocumentValue => structuredClone(value);

/**
 * A document store in the process's memory, for tests of code that uses a document store:
 * `MemoryDocumentStore.create().attach()`. Queries follow the semantics of `DocumentCondition`,
 * like the Couchbase driver; when the work of a transaction fails, its own writes are undone and
 * writes made meanwhile by others stay.
 */
export class MemoryDocumentStore extends DocumentStore<Data> {
  private readonly _data: Data = new Map();
  private readonly _counters = new Map<string, number>();
  private _isConnected = false;
  private _cas = 0;

  /** The setup of a memory document store. */
  static create(name?: string): DocumentSetup<MemoryDocumentStore> {
    return new DocumentSetup<MemoryDocumentStore>(name, (_o, n) => new MemoryDocumentStore(n));
  }

  protected constructor(name: string | undefined) {
    super('memory', name);
  }

  /**
   *
   */
  get native(): Data {
    return this._data;
  }

  /**
   *
   */
  get isConnected(): boolean {
    return this._isConnected;
  }

  /**
   *
   */
  get capabilities(): DocumentCapabilities {
    return { hasUniqueIndexes: false, hasTransactions: true, hasDateType: false };
  }

  /**
   *
   */
  connect(): Promise<void> {
    this._isConnected = true;
    return Promise.resolve();
  }

  /**
   *
   */
  close(): Promise<void> {
    this._isConnected = false;
    return Promise.resolve();
  }

  /**
   *
   */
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
}

/** A collection of `MemoryDocumentStore`. */
export class MemoryCollection extends DocumentCollection<Map<string, Stored>> {
  private readonly _store: MemoryDocumentStore;

  /** Takes the store and the name. */
  constructor(store: MemoryDocumentStore, name: string) {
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
    const value = copy(this._existing(key, options).value);
    for (const [path, v] of Object.entries(patch.set ?? {})) {
      const [parents, last] = splitPath(path);
      let target: Record<string, unknown> = value;
      for (const segment of parents) {
        const next = target[segment];
        target = isObject(next) ? next : (target[segment] = {});
      }
      target[last] = structuredClone(v);
    }
    for (const path of patch.unset ?? []) {
      const [parents, last] = splitPath(path);
      const parent = parents.length === 0 ? value : valueAt(value, parents.join('.'));
      if (isObject(parent)) {
        Reflect.deleteProperty(parent, last);
      }
    }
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
      .filter(([, d]) => where.every((c) => matchesWhere(d.value, c)))
      .sort(([, a], [, b]) => compare(a.value, b.value, query.orderBy ?? []));
    const offset = query.offset ?? 0;
    const window = found.slice(
      offset,
      query.limit === undefined ? undefined : offset + query.limit,
    );
    return Promise.resolve(window.map(([key, d]) => ({ key, value: copy(d.value), cas: d.cas })));
  }

  protected readCount(where: readonly DocumentWhere[]): Promise<number> {
    return Promise.resolve(
      [...this.native.values()].filter((d) => where.every((c) => matchesWhere(d.value, c))).length,
    );
  }

  protected readGroups(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    const where = query.where ?? [];
    const docs = [...this.native.values()]
      .map((d) => d.value)
      .filter((d) => where.every((c) => matchesWhere(d, c)));
    const byKey = new Map<string, { keys: unknown[]; docs: DocumentValue[] }>();
    for (const doc of docs) {
      const keys = query.groupBy.map((p) => {
        const v = valueAt(doc, p);
        return v === MISSING ? null : v;
      });
      const id = JSON.stringify(keys);
      const group = byKey.get(id) ?? { keys, docs: [] };
      group.docs.push(doc);
      byKey.set(id, group);
    }
    // Without groupBy, all documents are one group, also none.
    if (query.groupBy.length === 0 && byKey.size === 0) {
      byKey.set('[]', { keys: [], docs: [] });
    }
    // A row per group, so the conditions and the order of documents apply to it.
    const rows = [...byKey.values()].map(({ keys, docs: members }) => ({
      keys: Object.fromEntries(keys.map((k, i) => [`g${String(i)}`, k])),
      values: Object.fromEntries(query.values.map((v) => [v.as, valueOf(members, v)])),
    })) as DocumentValue[];
    const orders = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      return { path: at === -1 ? `values.${o.by}` : `keys.g${String(at)}`, direction: o.direction };
    });
    const found = rows
      .filter((r) =>
        (query.having ?? []).every((h) =>
          matches(r, {
            path: `values.${h.as}`,
            op: h.op,
            ...(h.values === undefined ? {} : { values: h.values }),
          }),
        ),
      )
      .sort((a, b) => compare(a, b, orders));
    const offset = query.offset ?? 0;
    const window = found.slice(
      offset,
      query.limit === undefined ? undefined : offset + query.limit,
    );
    const groups: DocumentGroup[] = window.map((r) => ({
      keys: query.groupBy.map((_p, i) => (r['keys'] as Record<string, unknown>)[`g${String(i)}`]),
      values: r['values'] as Record<string, number | null>,
    }));
    return Promise.resolve({ groups, total: found.length });
  }

  // The memory store needs no indexes; the base has already checked the definition.
  protected writeIndex(): Promise<void> {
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
    const cas = this._store.nextCas();
    this.native.set(key, { value: copy(value), cas });
    return cas;
  }
}

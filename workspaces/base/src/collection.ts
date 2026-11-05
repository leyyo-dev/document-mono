import { BaseError, DeveloperError } from '@leyyo/core';
import { DocumentStoreError, DocumentUnavailableError } from './errors.ts';
import {
  queryCheck,
  type DocumentCondition,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentQuery,
  type DocumentWhere,
} from './query.ts';
import type { DocumentStore } from './store.ts';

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
}

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_KEY_BYTES = 250;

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
  readonly store: DocumentStore;

  /**
   * Takes the store and the name.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  protected constructor(store: DocumentStore, name: string) {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.document.invalid-collection',
        'A collection name is letters, digits and underscores, starting with a letter',
        { name },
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
    return this._run('get', () => this.readOne(key));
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
        'A counter step is a positive integer and its start a non-negative one',
        { delta, initial },
      );
    }
    return this._run('increment', () => this.writeIncrement(key, delta, initial));
  }

  /** The documents that match the query. */
  async find(query: DocumentQuery = {}): Promise<DocumentRecord[]> {
    queryCheck.query(query);
    return this._run('find', () => this.readQuery(query));
  }

  /** How many documents match the conditions. */
  async count(
    where: readonly DocumentWhere[] = [],
    options: Pick<DocumentQuery, 'isConsistent'> = {},
  ): Promise<number> {
    queryCheck.query({ where });
    return this._run('count', () => this.readCount(where, options.isConsistent === true));
  }

  /**
   * The groups of the documents that match: their keys, their values and how many there are.
   * @throws {DeveloperError} `leyyo.document.invalid-group` and the errors of `find`'s checks.
   */
  async aggregate(query: DocumentGroupQuery): Promise<DocumentGroupResult> {
    queryCheck.group(query);
    return this._run('aggregate', () => this.readGroups(query));
  }

  /**
   * Creates the index unless it exists; run by a command, never on connect.
   * @throws {DeveloperError} `leyyo.document.invalid-index`.
   */
  async ensureIndex(index: DocumentIndex): Promise<void> {
    if (!NAME.test(index.name) || index.fields.length === 0) {
      throw new DeveloperError(
        'leyyo.document.invalid-index',
        'An index has a valid name and at least one field',
        { name: index.name },
      );
    }
    index.fields.forEach((f) => queryCheck.path(f));
    queryCheck.query({ where: index.where ?? [] });
    await this._run('ensureIndex', () => this.writeIndex(index));
  }

  /** Reads a document. */
  protected abstract readOne(key: string): Promise<DocumentRecord | undefined>;
  /** Reads documents in the order of the keys. */
  protected abstract readMany(keys: readonly string[]): Promise<(DocumentRecord | undefined)[]>;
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
        `A document key is not empty and at most ${String(MAX_KEY_BYTES)} bytes`,
        { key },
      );
    }
  }

  private _value(value: DocumentValue): void {
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new DeveloperError('leyyo.document.invalid-value', 'A document is a JSON object', {
        collection: this.name,
      });
    }
  }

  private async _run<T>(op: string, call: () => Promise<T>): Promise<T> {
    if (!this.store.isConnected) {
      throw new DocumentUnavailableError({ store: this.store.name, collection: this.name, op });
    }
    try {
      return await call();
    } catch (e) {
      if (e instanceof BaseError) {
        throw e;
      }
      throw DocumentStoreError.from(e, { store: this.store.name, collection: this.name, op });
    }
  }
}

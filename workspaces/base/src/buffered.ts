import { DeveloperError } from '@leyyo/core';
import type { DocumentCollection, DocumentRecord, DocumentValue } from './collection.ts';
import { DocumentExistsError } from './errors/document-exists.error.ts';
import { DocumentMissingError } from './errors/document-missing.error.ts';
import type { DocumentTransaction } from './base.ts';

/** A write a buffered transaction commits: one per document, its last state. */
export interface BufferedWrite {
  readonly op: 'insert' | 'replace' | 'remove';
  readonly collection: DocumentCollection;
  readonly key: string;
  /** The body to write; for `insert` and `replace`. */
  readonly value?: DocumentValue;
  /** The CAS the transaction read; a `replace` or `remove` commits only under it. */
  readonly cas?: string;
}

/** A document the transaction read and did not write; the commit checks it did not change. */
export interface BufferedRead {
  readonly collection: DocumentCollection;
  readonly key: string;
  /** Whether it existed when read. */
  readonly isFound: boolean;
  /** Its CAS when read. */
  readonly cas?: string;
}

/** Reads a document for a transaction, through the driver. */
export type BufferedReader = (
  collection: DocumentCollection,
  key: string,
) => Promise<DocumentRecord | undefined>;

interface Entry {
  readonly collection: DocumentCollection;
  readonly key: string;
  read?: { readonly isFound: boolean; readonly cas?: string; readonly value?: DocumentValue };
  pending?: { readonly op: BufferedWrite['op']; readonly value?: DocumentValue };
}

/**
 * The work of a transaction for stores whose transactions are not interactive (DynamoDB) or take
 * every read before the first write (Firestore). Reads go to the store at once; writes are kept
 * until the work returns, and the driver commits `writes` atomically, each under the CAS it read,
 * and checks that `reads` did not change. The work sees its own writes: a key it inserted or
 * replaced reads as written, one it removed as missing. `insert` of a key the work knows to exist
 * fails at once; any other conflict fails at the commit, with the same errors.
 */
export class BufferedTransaction implements DocumentTransaction {
  private readonly _read: BufferedReader;
  private readonly _entries = new Map<string, Entry>();
  private readonly _records = new WeakMap<DocumentRecord, Entry>();

  /** Takes how the driver reads a document. */
  constructor(read: BufferedReader) {
    this._read = read;
  }

  /** The writes to commit, one per document, in the order the work first touched them. */
  get writes(): BufferedWrite[] {
    return [...this._entries.values()].flatMap((e) =>
      e.pending === undefined
        ? []
        : [
            {
              op: e.pending.op,
              collection: e.collection,
              key: e.key,
              ...(e.pending.value === undefined ? {} : { value: e.pending.value }),
              ...(e.read?.cas === undefined ? {} : { cas: e.read.cas }),
            },
          ],
    );
  }

  /** The documents read and not written. */
  get reads(): BufferedRead[] {
    return [...this._entries.values()].flatMap((e) =>
      e.pending !== undefined || e.read === undefined
        ? []
        : [
            {
              collection: e.collection,
              key: e.key,
              isFound: e.read.isFound,
              ...(e.read.cas === undefined ? {} : { cas: e.read.cas }),
            },
          ],
    );
  }

  /** Reads a document: a write of this transaction first, else the store. */
  async get(collection: DocumentCollection, key: string): Promise<DocumentRecord | undefined> {
    const entry = this._entry(collection, key);
    if (entry.pending !== undefined) {
      return entry.pending.op === 'remove'
        ? undefined
        : this._record(entry, { key, value: structuredClone(entry.pending.value ?? {}) });
    }
    if (entry.read === undefined) {
      const found = await this._read(collection, key);
      entry.read =
        found === undefined
          ? { isFound: false }
          : {
              isFound: true,
              value: found.value,
              ...(found.cas === undefined ? {} : { cas: found.cas }),
            };
    }
    if (!entry.read.isFound) {
      return undefined;
    }
    return this._record(entry, {
      key,
      value: structuredClone(entry.read.value ?? {}),
      ...(entry.read.cas === undefined ? {} : { cas: entry.read.cas }),
    });
  }

  /**
   * @throws {DocumentExistsError} At once when the work wrote or read the key as existing.
   */
  insert(collection: DocumentCollection, key: string, value: DocumentValue): Promise<void> {
    const entry = this._entry(collection, key);
    const pending = entry.pending?.op;
    if (pending === 'insert' || pending === 'replace') {
      return Promise.reject(new DocumentExistsError({ key, collection: collection.name }));
    }
    if (pending === 'remove') {
      // Removed and inserted again: the document read is replaced.
      entry.pending = { op: 'replace', value: structuredClone(value) };
      return Promise.resolve();
    }
    if (entry.read?.isFound === true) {
      return Promise.reject(new DocumentExistsError({ key, collection: collection.name }));
    }
    entry.pending = { op: 'insert', value: structuredClone(value) };
    return Promise.resolve();
  }

  /**
   * @throws {DeveloperError} `leyyo.document.not-read` for a record this transaction did not read.
   * @throws {DocumentMissingError} When the work removed it.
   */
  replace(
    collection: DocumentCollection,
    record: DocumentRecord,
    value: DocumentValue,
  ): Promise<void> {
    const entry = this._own(collection, record);
    if (entry.pending?.op === 'remove') {
      return Promise.reject(
        new DocumentMissingError({ key: record.key, collection: collection.name }),
      );
    }
    // An insert of this work stays an insert, with the new body.
    entry.pending = {
      op: entry.pending?.op === 'insert' ? 'insert' : 'replace',
      value: structuredClone(value),
    };
    return Promise.resolve();
  }

  /**
   * @throws {DeveloperError} `leyyo.document.not-read` for a record this transaction did not read.
   * @throws {DocumentMissingError} When the work removed it already.
   */
  remove(collection: DocumentCollection, record: DocumentRecord): Promise<void> {
    const entry = this._own(collection, record);
    if (entry.pending?.op === 'remove') {
      return Promise.reject(
        new DocumentMissingError({ key: record.key, collection: collection.name }),
      );
    }
    if (entry.pending?.op === 'insert') {
      // Inserted and removed by the same work: nothing to write.
      delete entry.pending;
      return Promise.resolve();
    }
    entry.pending = { op: 'remove' };
    return Promise.resolve();
  }

  private _entry(collection: DocumentCollection, key: string): Entry {
    const id = JSON.stringify([collection.name, key]);
    let entry = this._entries.get(id);
    if (entry === undefined) {
      entry = { collection, key };
      this._entries.set(id, entry);
    }
    return entry;
  }

  private _record(entry: Entry, record: DocumentRecord): DocumentRecord {
    this._records.set(record, entry);
    return record;
  }

  /** The entry of a record this transaction read. */
  private _own(collection: DocumentCollection, record: DocumentRecord): Entry {
    const entry = this._records.get(record);
    if (entry?.collection.name !== collection.name) {
      throw new DeveloperError(
        'leyyo.document.not-read',
        `A transaction replaces or removes a record of the collection "${collection.name}" it did not read`,
        {
          key: record.key,
          collection: collection.name,
          hint: 'A transaction checks a replace or remove against the CAS it read itself; a record read outside it has no such guard.',
          fix: 'Read the record with tx.get(collection, key) inside the work and pass that record to tx.replace(...) or tx.remove(...).',
        },
      );
    }
    return entry;
  }
}

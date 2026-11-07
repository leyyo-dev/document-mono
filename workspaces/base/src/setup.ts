import { attachGuard, DeveloperError } from '@leyyo/core';
import { scanLimits, type DocumentStore } from './store.ts';
import { documents, type DocumentPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const storePool = documents as DocumentPoolImpl;

/** Creates the store from the collected options; a driver passes a closure over its constructor. */
export type DocumentFactory<S extends DocumentStore, O extends object> = (
  options: Readonly<Partial<O>>,
  name: string | undefined,
) => S;

/**
 * The setup of a document store: the driver's own method, `.attach()`. Each method is called at
 * most once; a setup is attached once, and one never attached stops the start.
 */
export class DocumentSetup<S extends DocumentStore, O extends object = object> {
  private readonly _name: string | undefined;
  private readonly _create: DocumentFactory<S, O>;
  private readonly _options: Partial<O> = {};
  private _isUsed = false;
  private _scanLimit: number | undefined;

  /** Takes the name given to `create` and how the store is made. */
  constructor(name: string | undefined, create: DocumentFactory<S, O>) {
    this._name = name;
    this._create = create;
    storePool.track(this);
  }

  /**
   * Creates the store and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.document.attached`, `leyyo.document.duplicate-name` and the
   * checks of the store.
   */
  attach(): S {
    this._assertOpen();
    attachGuard.check({
      kind: 'document store',
      name: this._name ?? 'default',
      owner: '@leyyo/document',
    });
    this._isUsed = true;
    const store = this._create(this._options, this._name);
    if (this._scanLimit !== undefined) {
      scanLimits.set(store, this._scanLimit);
    }
    storePool.add(this, store);
    return store;
  }

  /**
   * The most documents one call may read when the base answers a query the store cannot;
   * 10 000 when left out, `0` refuses every such query.
   * @throws {DeveloperError} `leyyo.document.invalid-scan-limit`,
   * `leyyo.document.repeated-option`, `leyyo.document.attached`.
   */
  scanLimit(limit: number): this {
    this._assertOpen();
    if (this._scanLimit !== undefined) {
      throw new DeveloperError(
        'leyyo.document.repeated-option',
        '.scanLimit() can be called once on a document setup',
        { method: 'scanLimit' },
      );
    }
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new DeveloperError(
        'leyyo.document.invalid-scan-limit',
        'A scan limit is a non-negative integer',
        { limit },
      );
    }
    this._scanLimit = limit;
    return this;
  }

  /**
   * Stores the options of one setup method.
   * @throws {DeveloperError} `leyyo.document.repeated-option`, `leyyo.document.attached`.
   */
  protected set<K extends keyof O>(key: K, value: O[K]): this {
    this._assertOpen();
    if (Object.hasOwn(this._options, key)) {
      throw new DeveloperError(
        'leyyo.document.repeated-option',
        `.${String(key)}() can be called once on a document setup`,
        { method: String(key) },
      );
    }
    this._options[key] = value;
    return this;
  }

  private _assertOpen(): void {
    if (this._isUsed) {
      throw new DeveloperError(
        'leyyo.document.attached',
        'This document setup is already attached; create a new one',
      );
    }
  }
}

import {
  attachGuard,
  DeveloperError,
  sourceSettings,
  type ConfigClass,
  type ConfigRef,
  HookSet,
  type HookTransport,
  type TransportHookOptions,
} from '@leyyo/core';
import type { DocumentHook } from './hooks.ts';
import { DOCUMENT_DEFAULT_NAME, type DocumentBase, type DocumentSettings } from './base.ts';
import { documents, type DocumentPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const storePool = documents as DocumentPoolImpl;

/** Creates a store from where its settings come from, its name and `.native(...)`. */
export type DocumentFactory<D extends DocumentBase, O extends object, C extends object, L> = (
  settings: DocumentSettings<O, C>,
  name: string,
  native: L | undefined,
) => D;

/**
 * What only the packages of leyyo use of a setup (`nam.1.6`).
 * @internal
 */
export interface DocumentSetupLeyyo<D extends DocumentBase> {
  /**
   * Creates the store without adding it to the pool, for a package that owns it: no
   * `attachGuard`, no name in `documents`; the package opens and closes it.
   * @throws {DeveloperError} `leyyo.document.missing-options`, `leyyo.document.no-config`,
   * `leyyo.document.attached`.
   */
  build(): D;
}

/**
 * The setup of a document store: `.configure(...)` (required), `.native(...)` and `.hook(...)`
 * (optional), `.attach()`. Each method but `.hook(...)` is called at most once; a setup is
 * attached once, and one never attached stops the start. `L` is the type of the library's own
 * options.
 */
export class DocumentSetup<
  D extends DocumentBase,
  O extends object,
  C extends object = O,
  L = never,
> {
  private readonly _name: string;
  private readonly _create: DocumentFactory<D, O, C, L>;
  private readonly _own: ConfigClass<C> | undefined;
  private _given: { readonly value: O | ConfigRef<C> } | undefined;
  private _native: { readonly value: L } | undefined;
  private _hooks: HookSet<DocumentHook> | undefined;
  private _isUsed = false;
  private _leyyo: DocumentSetupLeyyo<D> | undefined;

  /**
   * Takes the name given to `create`, how the store is made and the driver's own config
   * class (none for a driver without one).
   */
  constructor(
    name: string | undefined,
    create: DocumentFactory<D, O, C, L>,
    own: ConfigClass<C> | undefined,
  ) {
    this._name = name ?? DOCUMENT_DEFAULT_NAME;
    this._create = create;
    this._own = own;
    attachGuard.check({
      kind: 'document store',
      name: this._name,
      owner: '@leyyo/document',
      skipCreator: true,
    });
    storePool.track(this);
  }

  /**
   * The settings of the store: its options (`{ url, database }`), or its config, read at
   * bootstrap from the environment and the config files: the FQN token (`DOCUMENT_MONGODB_CONFIG`), the
   * config class, or an arrow returning it. A store named other than `main` reads
   * `<PREFIX>_<NAME>_*` (`DOCUMENT_MONGODB_ORDERS_URL`).
   * @throws {DeveloperError} `leyyo.document.repeated-option`, `leyyo.document.attached`.
   */
  configure(value: O | ConfigRef<C>): this {
    this._assertOpen();
    this._assertOnce(this._given, 'configure');
    this._given = { value };
    return this;
  }

  /**
   * The library's own options, which no environment variable carries (TLS objects, timeouts of
   * the client). Leyyo's own settings win over them; the driver says which.
   * @throws {DeveloperError} `leyyo.document.repeated-option`, `leyyo.document.attached`.
   */
  native(options: L): this {
    this._assertOpen();
    this._assertOnce(this._native, 'native');
    this._native = { value: options };
    return this;
  }

  /**
   * A hook of this store only, told when it opens and closes: an object of `DocumentHook`, or a
   * transport whose `send` takes the events on `document.opened` and `document.closed`. Unlike the
   * other methods it may be called several times; each call adds a hook. A store with hooks of
   * its own sends only to them, not to those of `documents.hook(...)` or of every data source,
   * unless one of those was attached with `override` (`docs/hooks.md` of leyyo/common-mono,
   * section 1.1). With a `digestKey`, secrets of the config go out as digests. Only the
   * application attaches.
   * @throws {DeveloperError} `leyyo.document.attached`, `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(value: DocumentHook | HookTransport, options?: TransportHookOptions): this {
    this._assertOpen();
    this._hooks ??= new HookSet<DocumentHook>('document', '@leyyo/document');
    this._hooks.add(value, options);
    return this;
  }

  /**
   * Creates the store and adds it to the pool; it opens at bootstrap.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package` (`attachGuard`), `leyyo.document.missing-options` without
   * `.configure(...)`, `leyyo.document.no-config`, `leyyo.document.attached`,
   * `leyyo.document.duplicate-name` and the checks of the store.
   */
  attach(): D {
    this._assertOpen();
    attachGuard.check({ kind: 'document store', name: this._name, owner: '@leyyo/document' });
    const store = this._build();
    storePool.add(this, store);
    return store;
  }

  /**
   * The view of the setup for the packages of leyyo.
   * @internal
   */
  get $leyyo(): DocumentSetupLeyyo<D> {
    this._leyyo ??= {
      build: () => {
        this._assertOpen();
        const store = this._build();
        storePool.untrack(this);
        return store;
      },
    };
    return this._leyyo;
  }

  /** Creates the store from what the setup was given. */
  private _build(): D {
    if (this._given === undefined) {
      throw new DeveloperError(
        'leyyo.document.missing-options',
        'A document setup needs .configure(...) before .attach()',
        { name: this._name, method: 'configure' },
      );
    }
    this._isUsed = true;
    const settings = sourceSettings.of(
      this._given.value,
      this._own,
      { area: 'document', name: this._name },
      DOCUMENT_DEFAULT_NAME,
    );
    const built = this._create(settings, this._name, this._native?.value);
    if (this._hooks !== undefined) {
      built.$leyyo.setHooks(this._hooks);
    }
    return built;
  }

  private _assertOnce(value: unknown, method: string): void {
    if (value !== undefined) {
      throw new DeveloperError(
        'leyyo.document.repeated-option',
        `.${method}() can be called once on a document setup`,
        { method },
      );
    }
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

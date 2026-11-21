import { DeveloperError, type HookTransport, type HookAddOptions, testResets } from '@leyyo/core';
import { DOCUMENT_DEFAULT_NAME, type DocumentBase } from './base.ts';
import { documentHooks, type DocumentHook } from './hooks.ts';

/** The document stores of the process, by name. */
export interface DocumentPool {
  /**
   * The store of the name (`main` when none is given).
   * @throws {DeveloperError} `leyyo.document.not-found` when there is none.
   */
  get(name?: string): DocumentBase;
  /** The store of the name, or `undefined`. */
  find(name?: string): DocumentBase | undefined;
  /** Every store, in the order they were attached. */
  list(): DocumentBase[];
  /**
   * Attaches a hook, told when a store opens and closes: an object of `DocumentHook`, or a
   * transport whose `send` takes the events on `document.opened` and `document.closed`. With a
   * `digestKey`, secrets of the config (`@Secret()`) go out as digests; without it they are left
   * out. A store with hooks of its own (`.hook(...)` of its setup) skips this one,
   * unless it was attached with `override`, which replaces them. Only the application attaches.
   * @throws {DeveloperError} `leyyo.core.pool.attach-in-construction`,
   * `leyyo.core.pool.attach-from-package`.
   */
  hook(hook: DocumentHook | HookTransport, options?: HookAddOptions): void;
  /** Only for tests: forgets every store, setup and hook without closing them. */
  $testReset(): void;
  /**
   * Members only leyyo packages use.
   * @internal
   */
  readonly $leyyo: DocumentPoolLeyyo;
}

/**
 * The members of `DocumentPool` only leyyo packages use: its `$leyyo` view.
 * @internal
 */
interface DocumentPoolLeyyo {
  /** Remembers a setup until it is attached. */
  track(setup: object): void;

  /** Forgets a setup that was built outside the pool (`DocumentSetup.$leyyo.build()`). */
  untrack(setup: object): void;

  /**
   * Adds an attached store.
   * @throws {DeveloperError} `leyyo.document.duplicate-name`.
   */
  add(setup: object, connection: DocumentBase): void;

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  verify(): void;
}

/** The pool with the methods the package uses itself; not exported from the package. */
class DocumentPoolImpl implements DocumentPool {
  private _view: DocumentPoolLeyyo | undefined;

  /**
   * Members only leyyo packages use.
   * @internal
   */
  get $leyyo(): DocumentPoolLeyyo {
    this._view ??= {
      track: (setup) => {
        this._track(setup);
      },
      untrack: (setup) => {
        this._untrack(setup);
      },
      add: (setup, connection) => {
        this._add(setup, connection);
      },
      verify: () => {
        this._verify();
      },
    };
    return this._view;
  }

  private readonly _connections = new Map<string, DocumentBase>();
  private readonly _pending = new Set<object>();

  get(name = DOCUMENT_DEFAULT_NAME): DocumentBase {
    const found = this._connections.get(name);
    if (found === undefined) {
      throw new DeveloperError(
        'leyyo.document.not-found',
        `No document store named "${name}" is attached`,
        {
          name,
          hint: 'The pool holds only attached setups, by name (main without one); they are attached at bootstrap at the latest.',
          fix: `Create the setup under this name, e.g. DocumentMongodb.named('${name}').configure(...), or ask for a name that is attached; read it after bootstrap.`,
        },
      );
    }
    return found;
  }

  find(name = DOCUMENT_DEFAULT_NAME): DocumentBase | undefined {
    return this._connections.get(name);
  }

  list(): DocumentBase[] {
    return [...this._connections.values()];
  }

  hook(hook: DocumentHook | HookTransport, options?: HookAddOptions): void {
    documentHooks.add(hook, options);
  }

  $testReset(): void {
    this._connections.clear();
    this._pending.clear();
    documentHooks.$testReset();
  }

  /** Remembers a setup until it is attached. */
  private _track(setup: object): void {
    this._pending.add(setup);
  }

  /** Forgets a setup that was built outside the pool (`DocumentSetup.$leyyo.build()`). */
  private _untrack(setup: object): void {
    this._pending.delete(setup);
  }

  /**
   * Adds an attached store.
   * @throws {DeveloperError} `leyyo.document.duplicate-name`.
   */
  private _add(setup: object, connection: DocumentBase): void {
    this._pending.delete(setup);
    if (this._connections.has(connection.name)) {
      throw new DeveloperError(
        'leyyo.document.duplicate-name',
        `A document store named "${connection.name}" is already attached`,
        {
          name: connection.name,
          hint: 'Document stores are told apart by their names; a second one with the same name could not be found again.',
          fix: `Create the "${connection.name}" setup once, or give the second one another name: ${connection.constructor.name}.create('other-name').`,
        },
      );
    }
    this._connections.set(connection.name, connection);
  }

  /**
   * Attaches every setup left without `.attach()`, in the order they were created; the host calls
   * it before it opens the connections.
   */
  private _verify(): void {
    for (const setup of [...this._pending]) {
      (setup as { attach(): unknown }).attach();
    }
  }
}

/** The document stores of the process: `documents.get('main')`. */
export const documents: DocumentPool = new DocumentPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.document.documents', () => {
  documents.$testReset();
});

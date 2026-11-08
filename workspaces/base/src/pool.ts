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
}

/** The pool with the methods the package uses itself; not exported from the package. */
export class DocumentPoolImpl implements DocumentPool {
  private readonly _connections = new Map<string, DocumentBase>();
  private readonly _pending = new Set<object>();

  get(name = DOCUMENT_DEFAULT_NAME): DocumentBase {
    const found = this._connections.get(name);
    if (found === undefined) {
      throw new DeveloperError('leyyo.document.not-found', 'No document store of this name', {
        name,
      });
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
  track(setup: object): void {
    this._pending.add(setup);
  }

  /** Forgets a setup that was built outside the pool (`DocumentSetup.$leyyo.build()`). */
  untrack(setup: object): void {
    this._pending.delete(setup);
  }

  /**
   * Adds an attached store.
   * @throws {DeveloperError} `leyyo.document.duplicate-name`.
   */
  add(setup: object, connection: DocumentBase): void {
    this._pending.delete(setup);
    if (this._connections.has(connection.name)) {
      throw new DeveloperError(
        'leyyo.document.duplicate-name',
        'A document store of this name is already attached',
        { name: connection.name },
      );
    }
    this._connections.set(connection.name, connection);
  }

  /**
   * Stops the start when a setup was created and never attached.
   * @throws {DeveloperError} `leyyo.document.not-attached`.
   */
  verify(): void {
    if (this._pending.size > 0) {
      throw new DeveloperError(
        'leyyo.document.not-attached',
        'A document setup was created but never attached',
        { count: this._pending.size },
      );
    }
  }
}

/** The document stores of the process: `documents.get('main')`. */
export const documents: DocumentPool = new DocumentPoolImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.document.documents', () => {
  documents.$testReset();
});

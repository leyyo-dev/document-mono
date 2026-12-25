import {
  closing,
  config,
  type Connection,
  ConnectionsConfig,
  type ConnectionDirection,
  DeveloperError,
  sourceHookTool,
  sourceSettings,
  type SourceSettings,
  timeLimits,
  type HookSet,
} from '@leyyo/core';
import { documentCalls } from './calls.ts';
import { DocumentConfig } from './config/document.config.ts';
import type { DocumentCollection, DocumentRecord, DocumentValue } from './collection.ts';
import type { DocumentConnectionScope } from './document-connection-scope.ts';
import { documentHooks, type DocumentHook } from './hooks.ts';
import { DocumentUnavailableError } from './errors/document-unavailable.error.ts';
import { documentLimits } from './limits.ts';

/** How long a connect waits for a close that runs before the config is loaded, as `ConnectionsConfig`. */
const OPEN_TIMEOUT_MS = 30_000;

/** What a driver can do natively; a caller checks it before it relies on one of them. */
export interface DocumentCapabilities {
  /** The store enforces unique indexes (`DocumentIndex.unique`). */
  readonly hasUniqueIndexes: boolean;
  /** `transaction` is atomic across documents and collections. */
  readonly hasTransactions: boolean;
  /** The store has a date type; otherwise dates are ISO strings. */
  readonly hasDateType: boolean;
  /**
   * `ensureIndex` calls may run at the same time, for one collection and for several, and are
   * faster for it: `ensureIndexes` then asks for all of them at once. `false` when missing.
   */
  readonly hasConcurrentIndexes?: boolean;
}

/**
 * The work of a transaction: every read and write goes through it, and either all writes happen
 * or none. Replace and remove take a record read in the same transaction.
 */
export interface DocumentTransaction {
  /** Reads a document inside the transaction, with the CAS a read outside it gives. */
  get(collection: DocumentCollection, key: string): Promise<DocumentRecord | undefined>;
  /** Inserts; fails the transaction with `DocumentExistsError` when the key is taken. */
  insert(collection: DocumentCollection, key: string, value: DocumentValue): Promise<void>;
  /** Replaces a document read by this transaction. */
  replace(
    collection: DocumentCollection,
    record: DocumentRecord,
    value: DocumentValue,
  ): Promise<void>;
  /** Removes a document read by this transaction. */
  remove(collection: DocumentCollection, record: DocumentRecord): Promise<void>;
}

/**
 * A client a driver opened and does not use yet. The base keeps it, or closes it when the open was
 * given up meanwhile, so a client that comes late never takes the place of a newer one.
 */
export interface DocumentOpened {
  /** Makes it the client of the store. */
  keep(): void;
  /** Closes it, unused. */
  close(): Promise<void> | void;
}

const NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const DEFAULT_SCAN_LIMIT = 10_000;

/** The scopes of a driver that opens one client for the process. */
const PROCESS_SCOPE: readonly DocumentConnectionScope[] = Object.freeze(['process']);

/** The options every document driver's options extend. */
export interface DocumentOptions {
  /**
   * The most documents one call may read when the base answers a query the store cannot; 10 000
   * when missing, `0` refuses every such query.
   */
  readonly scanLimit?: number | undefined;
  /**
   * Whether the store opens at start. Off by default (on for the memory store): it opens on its
   * first call, so its driver loads its library and connects only then, and a wrong secret shows
   * there. Its config is still read and checked at start. `DOCUMENT_EAGER` wins over it.
   */
  readonly eager?: boolean | undefined;
  /**
   * How long the client of the store lives: `process` (default), one client for the process;
   * `request`, one client per request, only on a driver that runs per request
   * (`connectionScopes`), else a developer error (`leyyo.document.unsupported-scope`). Given in
   * code only: no driver config reads it, as it follows the runtime, not the deployment.
   * It never opens at start: with `eager: true` or `DOCUMENT_EAGER=true` the request scope is a
   * developer error (`leyyo.document.eager-request`).
   */
  readonly connectionScope?: DocumentConnectionScope | undefined;
}

/** The name of a store created without one. */
export const DOCUMENT_DEFAULT_NAME = 'main';

/**
 * Where a store takes its settings from, given by its setup: the options themselves, or the config
 * section to read them from at bootstrap (`SourceSettings` of `@leyyo/core`).
 */
export type DocumentSettings<O extends object, C extends object> = SourceSettings<O, C>;

/**
 * What only the packages of leyyo use of a store (`nam.1.6`), e.g. a package that shares an
 * attached store.
 * @internal
 */
export interface DocumentBaseLeyyo<O> {
  /** The options of the store, read from its config on the first call (after the load). */
  options(): O;
  /** What `.native(...)` gave the driver; `undefined` without it. */
  readonly library: unknown;
  /**
   * Gives the store the hooks of its own (`.hook(...)` of its setup); its setup calls it
   * before it opens.
   */
  setHooks(own: HookSet<DocumentHook>): void;
  /**
   * Whether the store opens at start: `DOCUMENT_EAGER`, else its own `eager`, else the driver's
   * default (`defaultEager`). Reads its options (after the config load).
   */
  isEager(): boolean;
  /**
   * Gives the store its state in `connections` of `@leyyo/core`; `DocumentHost` calls it when it
   * registers the store, so the first call and `connect()` open it through that state.
   */
  setConnection(connection: Connection): void;
  /**
   * Opens a store left for its first call (`ensureOpen` of its connection: concurrent first calls
   * share one open); does nothing when it is open or was never registered by `DocumentHost`.
   */
  ensureOpen(): Promise<void>;
}

/**
 * A named connection to a document store. Drivers extend it; it opens on its first call (at
 * bootstrap when it is eager) and the lifecycle closes it at shutdown.
 */
export abstract class DocumentBase<
  N = unknown,
  O extends DocumentOptions = DocumentOptions,
  C extends object = O,
> {
  /**
   * The setup of the connection `main`, configured: `{Driver}.configure({ ... })`. The steps after
   * it (`.native(...)`, `.hook(...)`) chain; `.attach()` is optional: it builds the connection there
   * and returns it, else the connection is built when the application starts.
   */
  static configure<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    value: Parameters<S['configure']>[0],
  ): S {
    return this.create().configure(value);
  }

  /** The setup of a connection with a name, configured next: `{Driver}.named('reports').configure({ ... })`. */
  static named<S extends { configure(value: never): S }>(
    this: { create(name?: string): S },
    name: string,
  ): Pick<S, 'configure'> {
    const setup = this.create(name);
    return { configure: (value) => setup.configure(value) };
  }

  /**
   * What the driver does with its server: `outbound`, it only makes calls; nothing inbound is
   * mounted on a document store. Read by `DocumentHost` to decide when the store opens
   * (`connections.start` of `@leyyo/core`).
   */
  static direction: ConnectionDirection = 'outbound';

  /**
   * Whether a store of the driver opens at start when neither its own `eager` (option or key) nor
   * `DOCUMENT_EAGER` says: off, so it opens on its first call. The memory store says `true`: it
   * loads no library and opens nothing real, so its `native` reads right after the start;
   * `eager: false` still makes it open on its first call.
   */
  static defaultEager = false;

  /** The name of the store, unique among the document stores of the process. */
  readonly name: string;
  /** The driver, e.g. `couchbase`. */
  readonly tech: string;
  private readonly _sourceSettings: DocumentSettings<O, C>;
  private readonly _libraryGiven: unknown;
  private _resolved: O | undefined;
  private _leyyo: DocumentBaseLeyyo<O> | undefined;
  private _openedAt: number | undefined;
  private _connecting: Promise<void> | undefined;
  private _shutting: Promise<void> | undefined;
  private _ownHooks: HookSet<DocumentHook> | undefined;
  private _connection: Connection | undefined;

  /**
   * Takes the driver, the name, where the settings come from and what `.native(...)` gave. Options
   * given in code are checked here; a config when it is read.
   * @throws {DeveloperError} `leyyo.document.invalid-name`, `leyyo.document.invalid-scan-limit`,
   * `leyyo.document.unsupported-scope`,
   * `leyyo.document.eager-request`.
   */
  protected constructor(
    tech: string,
    name: string | undefined,
    settings: DocumentSettings<O, C>,
    library?: unknown,
  ) {
    const given = name ?? DOCUMENT_DEFAULT_NAME;
    if (!NAME.test(given)) {
      throw new DeveloperError(
        'leyyo.document.invalid-name',
        `The document store name "${given}" must be kebab-case`,
        {
          name: given,
          hint: 'Store names are lookup keys, health check names and metric labels; kebab-case keeps them one form everywhere.',
          fix: `Give the setup a kebab-case name: ${this.constructor.name}.create('orders-admin'), or ${this.constructor.name}.create() for main.`,
        },
      );
    }
    this.tech = tech;
    this.name = given;
    this._sourceSettings = settings;
    this._libraryGiven = library;
    if ('options' in settings) {
      this._checkScanLimit(settings.options);
      documentLimits.check(settings.options);
      this._checkScope(settings.options);
    }
  }

  /**
   * The view of the store for the packages of leyyo.
   * @internal
   */
  get $leyyo(): DocumentBaseLeyyo<O> {
    this._leyyo ??= {
      options: () => this.resolved(),
      library: this._libraryGiven,
      setHooks: (own) => {
        this._ownHooks = own;
      },
      isEager: () => this._isEager(),
      setConnection: (connection) => {
        this._connection = connection;
      },
      ensureOpen: async () => {
        if (!this.isConnected) {
          await this._connection?.ensureOpen();
        }
      },
    };
    return this._leyyo;
  }

  /**
   * The most documents one call may read when the base answers a query the store cannot (the
   * scan path of `DocumentCollection`); 10 000 unless the options say otherwise, `0` refuses
   * every scan.
   */
  get scanLimit(): number {
    return this.resolved().scanLimit ?? DEFAULT_SCAN_LIMIT;
  }

  /**
   * The options, resolved once: those given in code, or the values of the config, read after the
   * config is loaded. Drivers read them when they connect.
   * @throws {ConfigLoadError}, {DeveloperError} `leyyo.core.config.wrong-config`,
   * `leyyo.document.invalid-scan-limit`, `leyyo.document.unsupported-scope`,
   * `leyyo.document.eager-request`.
   */
  protected resolved(): O {
    if (this._resolved === undefined) {
      const read = sourceSettings.read(this._sourceSettings, { area: 'document', name: this.name });
      const options = 'options' in read ? read.options : this.toOptions(read.config);
      this._checkScanLimit(options);
      if (!('options' in read)) {
        // Options in code were checked at attach; a driver may turn the config's values.
        documentLimits.check(options);
        this._checkScope(options);
      }
      this._resolved = options;
    }
    return this._resolved;
  }

  /**
   * The options of a config: the config itself by default, since the config class implements the
   * options interface (`C` = `O`). A driver whose config differs (`dsr.3.5`) turns it here.
   */
  protected toOptions(values: C): O {
    return values as unknown as O;
  }

  /**
   * Whether the store opens at start: `DOCUMENT_EAGER`, else its own `eager`, else the driver's
   * `defaultEager`.
   */
  private _isEager(): boolean {
    const area = config.isLoaded ? config.get(DocumentConfig).eager : undefined;
    if (this._isPerRequest(area)) {
      return false;
    }
    return (
      area ??
      this.resolved().eager ??
      (this.constructor as { defaultEager?: boolean }).defaultEager === true
    );
  }

  /**
   * Refuses a `connectionScope` the driver does not run, and `eager: true` with the request scope.
   * @throws {DeveloperError} `leyyo.document.unsupported-scope`, `leyyo.document.eager-request`.
   */
  private _checkScope(options: O): void {
    const scope = this._scopeOf(options);
    if (this.connectionScopes.includes(scope)) {
      if (scope === 'request' && (options as { readonly eager?: boolean }).eager === true) {
        this._refuseEagerRequest('eager: true');
      }
      return;
    }
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.document.unsupported-scope',
      `${driver} (${this.name}) does not run with the connection scope ${scope}`,
      {
        connection: this.name,
        driver: this.tech,
        scope,
        scopes: [...this.connectionScopes],
        hint: 'A client per request is for runtimes that forbid reusing a socket across requests (Cloudflare Workers); the drivers of Node.js open one client for the process.',
        fix: `Leave connectionScope out of the options of ${driver} (process), or use a driver that runs per request.`,
      },
    );
  }

  /** The `connectionScope` of the options; `process` without it. */
  private _scopeOf(options: O): DocumentConnectionScope {
    return options.connectionScope ?? 'process';
  }

  /**
   * Whether the store has the request scope, so nothing opens it at start: its client opens per
   * request.
   * @throws {DeveloperError} `leyyo.document.eager-request` when `DOCUMENT_EAGER` (`area`) turns it
   * on.
   */
  private _isPerRequest(area: boolean | undefined): boolean {
    if (this._scopeOf(this.resolved()) !== 'request') {
      return false;
    }
    if (area === true) {
      this._refuseEagerRequest('DOCUMENT_EAGER=true');
    }
    return true;
  }

  /**
   * Refuses to open a store with the request scope at start.
   * @throws {DeveloperError} `leyyo.document.eager-request`.
   */
  private _refuseEagerRequest(given: string): never {
    const driver = this.constructor.name;
    throw new DeveloperError(
      'leyyo.document.eager-request',
      `${driver} (${this.name}) opens a client per request and cannot open at start (${given})`,
      {
        connection: this.name,
        driver: this.tech,
        given,
        hint: 'With connectionScope request the client opens for each request and closes after it; at start there is no request, so the store cannot be eager.',
        fix: `Leave eager out of the options of the "${this.name}" store (or set it false) and unset DOCUMENT_EAGER and DOCUMENT_<DRIVER>_EAGER, or use connectionScope process.`,
      },
    );
  }

  private _checkScanLimit(options: O): void {
    const limit = options.scanLimit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
      throw new DeveloperError(
        'leyyo.document.invalid-scan-limit',
        `The scan limit of the document store "${this.name}" must be a non-negative integer`,
        {
          connection: this.name,
          driver: this.tech,
          limit,
          hint: 'scanLimit is the most documents one query may read when the base scans; 0 refuses every scan.',
          fix: 'Give scanLimit a whole number of 0 or more, e.g. { scanLimit: 10000 } (DOCUMENT_{DRIVER}_SCAN_LIMIT in the config), or leave it out for 10 000.',
        },
      );
    }
  }

  /**
   * The client of the driver's library, for what Leyyo does not offer. A store opens at bootstrap
   * when it is eager, else on its first call; `await connect()` opens it before reading this.
   * With `connectionScope` `process` it is one object for the process; with `request` it may be
   * the client of the current request only: read it where it is used, never keep it in a field or
   * across requests (Workers refuse a socket of another request).
   * @throws {DeveloperError} `leyyo.document.not-open` before the store is connected.
   */
  abstract get native(): N;

  /**
   * How long the client of the store lives: `process` (default), one client opened once and
   * shared by every call until shutdown, so `native` is the same object for every call;
   * `request`, one client per request (an edge driver), so `native` belongs to the request that
   * reads it and is never kept beyond it. Read from the options, so after the config is loaded
   * for a config source.
   */
  get connectionScope(): DocumentConnectionScope {
    return this._scopeOf(this.resolved());
  }

  /**
   * The connection scopes the driver runs: `process` only; a driver that opens a client per
   * request adds `request`. Asked while the store is built, so a getter, never a field.
   */
  protected get connectionScopes(): readonly DocumentConnectionScope[] {
    return PROCESS_SCOPE;
  }

  /** Whether the connection is open. */
  abstract get isConnected(): boolean;

  /** What the driver does with its server: the `static direction` of its class. */
  get direction(): ConnectionDirection {
    return (this.constructor as { direction?: ConnectionDirection }).direction ?? 'outbound';
  }

  /** What the driver supports natively. */
  abstract get capabilities(): DocumentCapabilities;

  /**
   * Opens the connection: `DocumentHost` calls it at bootstrap for an eager store, else its first
   * call does, after the config is loaded; a store left for its first call opens through its state
   * in `connections` of `@leyyo/core`, so its health check pings it from then on. Once it is open,
   * the hooks are told (`opened`), without waiting for them: the store's own (`.hook(...)` of its
   * setup) when it has any, else those of `documents.hook(...)` and of every data source.
   * A second call while one is in flight waits for that one, so the driver opens one client; its own
   * `signal` ends only its wait.
   * @param signal aborts the open (the deadline of a shared first open, `CONNECTIONS_OPEN_TIMEOUT_MS`
   * of `@leyyo/core`): it fails at once with `DocumentUnavailableError`, so the next call opens
   * again, and a client that opens anyway is closed when it arrives. A driver whose library takes
   * a signal passes it on.
   * @throws {ConfigLoadError} when the config of the store is missing or wrong, and what the
   * driver's library throws.
   */
  async connect(signal?: AbortSignal): Promise<void> {
    if (this._connection?.isIdle === true) {
      // Its spec's open calls this again once the open was begun (no longer idle).
      return this._joined(this._connection.ensureOpen(), signal);
    }
    if (this._connecting !== undefined) {
      return this._joined(this._connecting, signal);
    }
    const connecting = this._open(signal);
    this._connecting = connecting;
    try {
      await connecting;
    } finally {
      if (this._connecting === connecting) {
        this._connecting = undefined;
      }
    }
  }

  /**
   * Waits for `work`, which others wait for too, no longer than `signal`: the caller gives up, the
   * work goes on.
   */
  private async _joined(work: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
    if (signal === undefined) {
      return work;
    }
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
      aborted.reject(
        new DocumentUnavailableError({
          connection: this.name,
          driver: this.tech,
          op: 'connect',
          reason: 'aborted',
        }),
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
    try {
      await Promise.race([work, aborted.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Opens the driver's client, then tells the hooks; `connect` keeps it in flight. */
  private async _open(signal: AbortSignal | undefined): Promise<void> {
    const opened = await this._openWithin(signal);
    try {
      opened?.keep();
    } catch (e) {
      // Nobody else holds the client.
      await closing.quietly(() => opened?.close(), {
        area: 'document',
        connection: this.name,
        what: 'client that could not be kept',
      });
      throw e;
    }
    if (this._openedAt !== undefined) {
      return;
    }
    this._openedAt = Date.now();
    sourceHookTool.opened(documentHooks, {
      area: 'document',
      tech: this.tech,
      name: this.name,
      driver: this,
      settings: this._sourceSettings,
      options: this.resolved(),
      library: this._libraryGiven,
      own: this._ownHooks,
    });
  }

  /**
   * `open` until `signal` aborts: then it fails at once, and a client that opens late is closed
   * when it arrives, whatever the store opened since.
   */
  private async _openWithin(signal: AbortSignal | undefined): Promise<DocumentOpened | undefined> {
    const aborted = Promise.withResolvers<never>();
    const state = { isAborted: false };
    const onAbort = (): void => {
      state.isAborted = true;
      aborted.reject(
        new DocumentUnavailableError({
          connection: this.name,
          driver: this.tech,
          op: 'connect',
          reason: 'aborted',
        }),
      );
    };
    if (signal?.aborted === true) {
      onAbort();
      return aborted.promise;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    const opening =
      this._shutting === undefined ? this.open(signal) : this._openAfter(this._shutting, signal);
    try {
      return (await Promise.race([opening, aborted.promise])) ?? undefined;
    } catch (e) {
      if (state.isAborted) {
        void opening.then(
          (late) =>
            closing.quietly(() => this._drop(late ?? undefined), {
              area: 'document',
              connection: this.name,
              what: 'client of an open given up',
            }),
          // An open that fails late opened nothing.
          () => undefined,
        );
      }
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  /**
   * `open` once a close that runs has ended, however it ended; not when `signal` aborted meanwhile.
   * @throws {DocumentUnavailableError} When the close takes longer than an open may
   * (`CONNECTIONS_OPEN_TIMEOUT_MS`).
   */
  private async _openAfter(
    shutting: Promise<void>,
    signal: AbortSignal | undefined,
  ): Promise<DocumentOpened | undefined> {
    const timeoutMs = config.isLoaded
      ? config.get(ConnectionsConfig).openTimeoutMs
      : OPEN_TIMEOUT_MS;
    if (await timeLimits.outlasts(shutting, timeoutMs)) {
      throw new DocumentUnavailableError({
        connection: this.name,
        driver: this.tech,
        op: 'connect',
        reason: 'closing',
        timeoutMs,
      });
    }
    signal?.throwIfAborted();
    return (await this.open(signal)) ?? undefined;
  }

  /**
   * Closes the client of an open given up. A driver that gave none keeps it itself: the store is
   * shut then, unless it opened, or opens, again.
   */
  private async _drop(late: DocumentOpened | undefined): Promise<void> {
    if (late !== undefined) {
      await late.close();
    } else if (this._connecting === undefined && this._openedAt === undefined) {
      await this.shut();
    }
  }

  /**
   * Closes the connection; the lifecycle calls it at shutdown. The same hooks as at `connect` are
   * told (`closed`), without waiting for them. An open still in flight is waited for and its
   * client closed, so none is left behind. A `connect` during the close opens after it, so the
   * hooks hear `closed` before the next `opened`; a second close meanwhile waits for the first.
   */
  async close(): Promise<void> {
    if (this._connecting !== undefined) {
      // Its failure belongs to the caller of `connect`; there is nothing more to close then.
      await this._connecting.catch(() => undefined);
    }
    if (this._shutting === undefined) {
      // Cleared here, after it was set: a shut that throws in the call itself settles at once.
      const shutting = this._shutAndTell().finally(() => {
        if (this._shutting === shutting) {
          this._shutting = undefined;
        }
      });
      this._shutting = shutting;
    }
    await this._shutting;
  }

  /** Shuts the driver's client, then tells the hooks; `close` keeps it in flight. */
  private async _shutAndTell(): Promise<void> {
    try {
      await this.shut();
    } finally {
      // The store counts as closed even when the library failed to close it.
      const openedAt = this._openedAt;
      this._openedAt = undefined;
      if (openedAt !== undefined) {
        sourceHookTool.closed(documentHooks, {
          area: 'document',
          tech: this.tech,
          name: this.name,
          openedAt,
          own: this._ownHooks,
        });
      }
    }
  }

  /**
   * Opens the connection of the driver's library; does nothing when it is open. `signal` is
   * aborted when the open is given up; a library that takes a signal gets it. A driver gives the
   * client it opened to the base (`DocumentOpened`), which keeps it, or closes it when the open was
   * given up; one that keeps its client itself gives nothing.
   */
  protected abstract open(
    signal?: AbortSignal,
  ): Promise<DocumentOpened | undefined> | Promise<void>;

  /** Closes the connection of the driver's library; does nothing when it is closed. */
  protected abstract shut(): Promise<void>;

  /**
   * The collection of the name; collections are created by a command, not here.
   * @throws {DeveloperError} `leyyo.document.invalid-collection`.
   */
  abstract collection(name: string): DocumentCollection;

  /**
   * Answers when the store does; for health checks.
   * @throws {DocumentUnavailableError} When it does not.
   */
  async ping(): Promise<void> {
    await documentCalls.guarded({ store: this }, 'ping', () => this.sendPing());
  }

  /**
   * Runs the work in a transaction; an error thrown by the work rolls it back and comes out as it
   * was thrown. Errors of the store (a call on the transaction, the commit) are mapped to the
   * errors of the document base, as every other call's.
   * @throws {DeveloperError} `leyyo.document.no-transactions` when the driver has none.
   */
  async transaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T> {
    if (!this.capabilities.hasTransactions) {
      throw new DeveloperError(
        'leyyo.document.no-transactions',
        `The document store "${this.name}" (${this.tech}) has no transactions`,
        {
          connection: this.name,
          driver: this.tech,
          hint: 'A driver runs transactions only when its capabilities say hasTransactions; this one does not.',
          fix: 'Check store.capabilities.hasTransactions before calling transaction(...), write the documents one by one with CAS checks, or use a driver with transactions.',
        },
      );
    }
    // The work's own error comes out as it was thrown; errors of the store (its calls on the
    // transaction, the commit) are mapped. The last attempt counts: a driver may run the work
    // again after a transient error.
    let failure: { error: unknown } | undefined;
    const attempt = async (tx: DocumentTransaction): Promise<T> => {
      failure = undefined;
      const fromStore = new Set<unknown>();
      const call = async <R>(run: () => Promise<R>): Promise<R> => {
        try {
          return await run();
        } catch (e) {
          fromStore.add(e);
          throw e;
        }
      };
      const tracked: DocumentTransaction = {
        get: (c, k) => call(() => tx.get(c, k)),
        insert: (c, k, v) => call(() => tx.insert(c, k, v)),
        replace: (c, r, v) => call(() => tx.replace(c, r, v)),
        remove: (c, r) => call(() => tx.remove(c, r)),
      };
      try {
        return await work(tracked);
      } catch (e) {
        if (!fromStore.has(e)) {
          failure = { error: e };
        }
        throw e;
      }
    };
    return this._run(
      'transaction',
      () => this.runTransaction(attempt),
      () => failure,
    );
  }

  /** Sends a ping. */
  protected abstract sendPing(): Promise<void>;
  /** Runs the work atomically; rethrows the work's own error. */
  protected abstract runTransaction<T>(work: (tx: DocumentTransaction) => Promise<T>): Promise<T>;

  /** Runs a call and measures it on `documentMetrics`. */
  private _run<T>(
    op: string,
    call: () => Promise<T>,
    own?: () => { error: unknown } | undefined,
  ): Promise<T> {
    return documentCalls.run({ store: this }, op, call, own === undefined ? {} : { own });
  }
}

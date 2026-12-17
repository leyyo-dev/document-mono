import {
  connections,
  Injectable,
  type Connection,
  type ConnectionSpec,
  logger,
  OnBootstrap,
  OnShutdown,
  type HookCall,
  healthChecks,
} from '@leyyo/core';
import { DocumentUnavailableError } from './errors/document-unavailable.error.ts';
import { documents } from './pool.ts';
import type { DocumentBase } from './base.ts';

const log = logger.named('leyyo.document.DocumentHost');

/**
 * How long `DocumentHost` waits at shutdown for one store to close before it says so and goes on,
 * in milliseconds: below the 10 s core gives a shutdown hook, so a store that hangs is named in the
 * log.
 */
export const DOCUMENT_CLOSE_TIMEOUT_MS = 8_000;

// The pool with the methods the package uses itself.

/**
 * Puts the document stores into the lifecycle: an eager store opens at bootstrap, any other on its
 * first call; all close at shutdown.
 * Every store gets a non-critical health check, `document-<name>`, through `healthChecks` of
 * `@leyyo/core`; it runs once the application plugs a health package into the core. Joins the
 * application when the package is imported; never call it yourself.
 */
@Injectable()
export class DocumentHost {
  /**
   * Attaches the setups left without `.attach()` and reads the config of every store (a wrong
   * config stops the start, opened or not), then opens the eager stores (`.configure({ eager: true
   * })`, `DOCUMENT_<DRIVER>_EAGER`, `DOCUMENT_EAGER`, the memory store); a required one that fails
   * stops the start, an optional one (`.optional()`) is tried again in the background. Any other
   * store opens on its first call (its driver loads its library then), and its health check is
   * `UP` (idle) until then.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    documents.$leyyo.verify();
    const list = documents.list();
    // Read and checked at start, also for a store that opens later.
    list.forEach((c) => c.$leyyo.options());
    const specs = list.map((c) => {
      const spec = this._specOf(c);
      c.$leyyo.setConnection(connections.register(spec));
      return spec;
    });
    await connections.startAll(specs);
    this._registerChecks();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning. A store that has not closed within `timeoutMs`
   * (`DOCUMENT_CLOSE_TIMEOUT_MS`, 8 s; `0` waits as long as it takes) is logged once as a warning
   * and goes on closing in the background; a later failure of it is logged too.
   */
  @OnShutdown()
  async close(limit?: number | HookCall): Promise<void> {
    // The lifecycle calls a hook with its HookCall: the budget is the default, cut to the time the
    // hook has left; a direct call may give the budget itself.
    const timeoutMs =
      typeof limit === 'number'
        ? limit
        : Math.min(
            DOCUMENT_CLOSE_TIMEOUT_MS,
            limit === undefined || !(limit.timeoutMs > 0) ? Infinity : limit.timeoutMs,
          );
    connections.stop('document');
    // A close builds nothing: a setup left without .attach() was never started.
    const list = documents.$leyyo.attached();
    const results = await Promise.allSettled(list.map((c) => this._closeWithin(c, timeoutMs)));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        log.warn('A document store failed to close', r.reason, { store: list[index]?.name });
      }
    });
  }

  /**
   * Closes a store, waiting at most `timeoutMs`; past it the close goes on in the background and
   * its failure is logged there.
   */
  private async _closeWithin(store: DocumentBase, timeoutMs: number): Promise<void> {
    const closing = store.close();
    if (timeoutMs <= 0) {
      await closing;
      return;
    }
    const fields = { store: store.name };
    // Written by the timer.
    const wait = { isLate: false };
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        wait.isLate = true;
        resolve();
      }, timeoutMs);
    });
    const closed = closing.catch((e: unknown) => {
      if (!wait.isLate) {
        throw e;
      }
      log.warn('A document store failed to close', e, fields);
    });
    try {
      await Promise.race([closed, late]);
    } finally {
      clearTimeout(timer);
    }
    if (wait.isLate) {
      log.warn('A document store did not close in time; it goes on closing in the background', {
        ...fields,
        timeoutMs,
      });
    }
  }

  /** How `connections` opens a store, and when (its direction, whether it is eager). */
  private _specOf(store: DocumentBase): ConnectionSpec {
    return {
      area: 'document',
      name: store.name,
      open: (signal?: AbortSignal) => store.connect(signal),
      probe: () => connections.probe(store),
      unavailable: () =>
        new DocumentUnavailableError({ connection: store.name, driver: store.tech, op: 'down' }),
      direction: store.direction,
      isEager: store.$leyyo.isEager(),
    };
  }

  /** A non-critical check per store, `document-<name>`, registered once per process. */
  private _registerChecks(): void {
    for (const connection of documents.list()) {
      const name = `document-${connection.name}`;
      if (!healthChecks.has(name)) {
        healthChecks.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
      }
    }
  }

  /** The state of a store for its health check, once it was registered. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('document', name);
    return connection === undefined ? {} : { connection };
  }
}

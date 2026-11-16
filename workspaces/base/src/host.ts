import {
  connections,
  Injectable,
  type Connection,
  logger,
  OnBootstrap,
  OnShutdown,
  packageGuard,
} from '@leyyo/core';
import { DocumentUnavailableError } from './errors/document-unavailable.error.ts';
import { documentMetrics } from './metrics.ts';
import { healthChecks, documents, type DocumentPoolImpl } from './pool.ts';
import type { DocumentBase } from './base.ts';

/**
 * How long `DocumentHost` waits at shutdown for one store to close before it says so and goes on,
 * in milliseconds: below the 10 s core gives a shutdown hook, so a store that hangs is named in the
 * log.
 */
export const DOCUMENT_CLOSE_TIMEOUT_MS = 8_000;

// The pool with the methods the package uses itself.
const storePool = documents as DocumentPoolImpl;

/**
 * Puts the document stores into the lifecycle: they open at bootstrap and close at shutdown.
 * When the application has imported `@leyyo/app-infra`, every store gets a non-critical
 * health check, `document-<name>`, and `documentMetrics` measures the operations. Joins the application when the package is imported; never
 * call it yourself.
 */
@Injectable()
export class DocumentHost {
  /**
   * Opens every attached connection; a required one that fails stops the start, an optional one
   * (`.optional()`) is tried again in the background.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    storePool.verify();
    await Promise.all(
      storePool.list().map((c) =>
        connections.open({
          area: 'document',
          name: c.name,
          open: () => c.connect(),
          probe: () => (c.isConnected ? c.ping() : c.connect()),
          unavailable: () => new DocumentUnavailableError({ store: c.name, op: 'down' }),
        }),
      ),
    );
    await this._attachInfra();
  }

  /**
   * Closes every connection; one that fails to close does not keep the others open, and its error
   * is logged as a warning. A store that has not closed within `timeoutMs`
   * (`DOCUMENT_CLOSE_TIMEOUT_MS`, 8 s; `0` waits as long as it takes) is logged once as a warning
   * and goes on closing in the background; a later failure of it is logged too.
   */
  @OnShutdown()
  async close(timeoutMs: number = DOCUMENT_CLOSE_TIMEOUT_MS): Promise<void> {
    connections.stop('document');
    const list = storePool.list();
    const results = await Promise.allSettled(list.map((c) => this._closeWithin(c, timeoutMs)));
    results.forEach((r, index) => {
      if (r.status === 'rejected') {
        logger
          .named(this)
          .warn('A document store failed to close', r.reason, { store: list[index]?.name });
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
      logger.named(this).warn('A document store failed to close', e, fields);
    });
    try {
      await Promise.race([closed, late]);
    } finally {
      clearTimeout(timer);
    }
    if (wait.isLate) {
      logger
        .named(this)
        .warn('A document store did not close in time; it goes on closing in the background', {
          ...fields,
          timeoutMs,
        });
    }
  }

  /**
   * A check per store and the metrics of `documentMetrics`, when the application has imported
   * `@leyyo/app-infra`; it is never loaded from here, so an application without it gets no infra endpoints.
   */
  private async _attachInfra(): Promise<void> {
    if (!packageGuard.has('@leyyo/app-infra')) {
      return;
    }
    const infra = await import('@leyyo/app-infra');
    documentMetrics.attach(infra.metrics);
    for (const connection of storePool.list()) {
      const name = `document-${connection.name}`;
      if (!healthChecks.has(name)) {
        infra.health.register({
          name,
          critical: false,
          ...this._connectionOf(connection.name),
          check: () => connection.ping(),
        });
        healthChecks.add(name);
      }
    }
  }

  /** The state of a store for its health check, once it was opened. */
  private _connectionOf(name: string): { connection?: Connection } {
    const connection = connections.find('document', name);
    return connection === undefined ? {} : { connection };
  }
}

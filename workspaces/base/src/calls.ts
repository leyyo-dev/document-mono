import { BaseError, connections } from '@leyyo/core';
import { DocumentStoreError } from './errors/document-store.error.ts';
import { DocumentUnavailableError } from './errors/document-unavailable.error.ts';
import { documentMetrics, type DocumentResult } from './metrics.ts';

/** Where a call goes: a store, and one of its collections when the call is on one. */
interface DocumentCallTarget {
  readonly store: {
    readonly name: string;
    readonly tech: string;
    readonly isConnected: boolean;
    readonly $leyyo: { ensureOpen(): Promise<void> };
  };
  readonly collection?: string;
}

/** How a call ends besides its value. */
interface DocumentCallOptions<T> {
  /** An error the caller's own work threw (a transaction's work): rethrown as it is. */
  readonly own?: () => { error: unknown } | undefined;
  /** Whether a read found something; `false` is measured as `not-found`. */
  readonly isFound?: (value: T) => boolean;
}
/** Runs the calls of the stores and their collections the same way. */
export interface DocumentCalls {
  /**
   * Runs a call and measures it on `documentMetrics`. While an optional store is down, it fails
   * at once.
   */
  run<T>(
    target: DocumentCallTarget,
    op: string,
    call: () => Promise<T>,
    options?: DocumentCallOptions<T>,
  ): Promise<T>;
  /**
   * Runs a call, maps its error and tells the state of an optional store the result. A store left
   * for its first call opens first (concurrent first calls share one open); one that is closed
   * fails with `DocumentUnavailableError`. An error that
   * `own` gives is rethrown as it is and is not told to the store's state: only errors of the store
   * itself mark it down.
   */
  guarded<T>(
    target: DocumentCallTarget,
    op: string,
    call: () => Promise<T>,
    own?: () => { error: unknown } | undefined,
  ): Promise<T>;
}

class DocumentCallsImpl implements DocumentCalls {
  async run<T>(
    target: DocumentCallTarget,
    op: string,
    call: () => Promise<T>,
    options: DocumentCallOptions<T> = {},
  ): Promise<T> {
    connections.find('document', target.store.name)?.assertUp();
    const startedAt = performance.now();
    let result: DocumentResult = 'ok';
    try {
      const value = await this.guarded(target, op, call, options.own);
      if (options.isFound?.(value) === false) {
        result = 'not-found';
      }
      return value;
    } catch (e) {
      result = documentMetrics.resultOf(e);
      throw e;
    } finally {
      documentMetrics.measured(
        target.store.name,
        op,
        result,
        (performance.now() - startedAt) / 1000,
      );
    }
  }

  async guarded<T>(
    target: DocumentCallTarget,
    op: string,
    call: () => Promise<T>,
    own?: () => { error: unknown } | undefined,
  ): Promise<T> {
    const params = {
      connection: target.store.name,
      driver: target.store.tech,
      ...(target.collection === undefined ? {} : { collection: target.collection }),
      op,
    };
    if (!target.store.isConnected) {
      // Its open fails as the open of the host would: a required store rethrows, an optional one
      // is marked down and fails with its unavailable error.
      try {
        await target.store.$leyyo.ensureOpen();
      } catch (e) {
        throw e instanceof BaseError ? e : DocumentStoreError.from(e, params);
      }
    }
    if (!target.store.isConnected) {
      throw new DocumentUnavailableError(params);
    }
    const connection = connections.find('document', target.store.name);
    try {
      const value = await call();
      connection?.report();
      return value;
    } catch (e) {
      const failure = own?.();
      if (failure !== undefined) {
        // The caller's own error says nothing of the store: it never marks the store down (a 503
        // of the work would) nor up.
        throw failure.error;
      }
      const error = e instanceof BaseError ? e : DocumentStoreError.from(e, params);
      connection?.report(error);
      throw error;
    }
  }
}

/** The runner of every store and collection call. */
export const documentCalls: DocumentCalls = new DocumentCallsImpl();

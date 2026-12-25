import type { PluginConfig } from '@azure/cosmos';
import { DocumentTimeoutError } from '@leyyo/document';
import { AsyncLocalStorage } from 'node:async_hooks';

/** What a limited call is, for its error. */
export interface LimitedCall {
  /** What the error carries: the operation, the key, the collection, ... */
  readonly params: Readonly<Record<string, unknown>>;
  /** Whether the call changes data: out of time, it may have happened anyway. */
  readonly isWrite?: boolean;
  /** Ends the call early (a first open given up). */
  readonly signal?: AbortSignal | undefined;
}

/**
 * The time limit of a whole call of a store. The SDK's `connectionPolicy.requestTimeout` bounds one
 * request only: a read that times out is sent again up to 120 times, a 429 waits as long as the
 * service asks, and the requests the SDK adds itself (the partition key, the query plan) do not
 * take the `abortSignal` of the call. So the call races a timer, and every request sent under it
 * gets the signal of that timer (`plugin`), which the SDK does not retry past.
 */
export class CallLimit {
  private readonly _limitMs: () => number;
  /** The signal of the running call. */
  private readonly _running = new AsyncLocalStorage<AbortSignal>();

  /** Takes the limit in milliseconds, read at every call; `0` for none. */
  constructor(limitMs: () => number) {
    this._limitMs = limitMs;
  }

  /** The SDK's plugin that gives each request, tries again included, the signal of its call. */
  readonly plugin: PluginConfig = {
    on: 'request',
    plugin: (context, _node, next) => {
      const signal = this._running.getStore();
      if (signal !== undefined) {
        // In place: the SDK sends the context it made, not the one given to `next`.
        context.options = { abortSignal: signal, ...context.options };
      }
      return next(context);
    },
  };

  /**
   * Runs a call within the limit; one inside another shares the limit of the outer one.
   * @throws {DocumentTimeoutError} When it runs out of time, with `isAmbiguous: true` for a write.
   */
  async run<T>(call: LimitedCall, work: () => Promise<T>): Promise<T> {
    if (this._running.getStore() !== undefined) {
      return work();
    }
    const limitMs = this._limitMs();
    const controller = new AbortController();
    const ambiguous = call.isWrite === true ? { isAmbiguous: true } : {};
    const { promise: ended, reject } = Promise.withResolvers<never>();
    const stop = (e: unknown): void => {
      // The caller first: the abort fails the request, and that error must not win.
      reject(e);
      controller.abort(e);
    };
    const onAbort = (): void => {
      stop(call.signal?.reason);
    };
    const timer =
      limitMs > 0
        ? setTimeout(() => {
            stop(new DocumentTimeoutError({ ...call.params, timeoutMs: limitMs, ...ambiguous }));
          }, limitMs)
        : undefined;
    call.signal?.addEventListener('abort', onAbort, { once: true });
    if (call.signal?.aborted === true) {
      onAbort();
    }
    try {
      return await Promise.race([ended, this._running.run(controller.signal, work)]);
    } catch (e) {
      if (
        !(e instanceof DocumentTimeoutError) ||
        call.isWrite !== true ||
        e.params['isAmbiguous'] === true
      ) {
        throw e;
      }
      // The SDK's own timeout of one request, or a 408 of the service.
      const params = { ...e.params, ...ambiguous };
      const [cause] = e.$causes;
      throw cause === undefined
        ? new DocumentTimeoutError(params)
        : DocumentTimeoutError.from(cause, params);
    } finally {
      clearTimeout(timer);
      call.signal?.removeEventListener('abort', onAbort);
    }
  }
}

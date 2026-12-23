import { testResets } from '@leyyo/core';
import type { DocumentBase } from './base.ts';

/**
 * Tells the host of the stores attached after it opened the others (inside a bootstrap hook
 * that runs after it, or while the application runs), so they join the lifecycle too (record-39).
 * Internal to `@leyyo/document`.
 */
export interface DocumentAttachWatch {
  /** Sets who is told of every store attached from now on; the host, once it took its list. */
  watch(listener: (store: DocumentBase) => void): void;
  /** Ends the watch; the host at shutdown. */
  unwatch(): void;
  /** Tells the listener of an attached store; the pool calls it. Nothing without a listener. */
  added(store: DocumentBase): void;
}

class DocumentAttachWatchImpl implements DocumentAttachWatch {
  private _listener: ((store: DocumentBase) => void) | undefined;

  watch(listener: (store: DocumentBase) => void): void {
    this._listener = listener;
  }

  unwatch(): void {
    this._listener = undefined;
  }

  added(store: DocumentBase): void {
    this._listener?.(store);
  }
}

/** The watch of the stores attached after `DocumentHost` started. */
export const documentAttachWatch: DocumentAttachWatch = new DocumentAttachWatchImpl();

// Back to the start in a test: a host of an earlier test never opens what a later one attaches.
testResets.register('leyyo.document.attach-watch', () => {
  documentAttachWatch.unwatch();
});

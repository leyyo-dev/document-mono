import { Injectable, OnBootstrap, OnShutdown } from '@leyyo/core';
import { documents, type DocumentPoolImpl } from './pool.ts';

// The pool with the methods the package uses itself.
const storePool = documents as DocumentPoolImpl;

/**
 * Puts the document stores into the lifecycle: they open at bootstrap and close at shutdown.
 * Joins the application when the package is imported; never call it yourself.
 */
@Injectable()
export class DocumentHost {
  /**
   * Opens every attached connection.
   * @throws {DeveloperError} `leyyo.document.not-attached` when a setup was never attached.
   */
  @OnBootstrap()
  async connect(): Promise<void> {
    storePool.verify();
    await Promise.all(storePool.list().map((c) => c.connect()));
  }

  /** Closes every connection; one that fails to close does not keep the others open. */
  @OnShutdown()
  async close(): Promise<void> {
    await Promise.allSettled(storePool.list().map((c) => c.close()));
  }
}

import { DeveloperError } from '@leyyo/core';
import type Couchbase from 'couchbase';

/** The Couchbase SDK, `couchbase`. */
type CouchbaseModule = typeof Couchbase;

/**
 * The Couchbase SDK of the driver, loaded when a store opens (`await import(...)`): an application
 * whose store never opens never loads it, nor its native binding.
 */
interface CouchbaseSdk {
  /** The SDK, loaded on the first call; concurrent first calls share one load. */
  load(): Promise<CouchbaseModule>;
  /** The SDK once it was loaded, else `undefined`: no error of it can exist before. */
  readonly loaded: CouchbaseModule | undefined;
  /**
   * The SDK, for the code that runs once a store is open.
   * @throws {DeveloperError} `leyyo.document.couchbase.not-loaded` before a store opened.
   */
  get(): CouchbaseModule;
}

class CouchbaseSdkImpl implements CouchbaseSdk {
  private _loading: Promise<CouchbaseModule> | undefined;
  private _loaded: CouchbaseModule | undefined;

  get loaded(): CouchbaseModule | undefined {
    return this._loaded;
  }

  load(): Promise<CouchbaseModule> {
    this._loading ??= import('couchbase').then((m) => {
      this._loaded = m.default;
      return m.default;
    });
    return this._loading;
  }

  get(): CouchbaseModule {
    if (this._loaded === undefined) {
      throw new DeveloperError(
        'leyyo.document.couchbase.not-loaded',
        'The Couchbase SDK is loaded when a Couchbase store opens',
        {
          hint: 'The driver loads couchbase on the first open of a store; this code ran before any.',
          fix: 'Open the store first (await connect(), or a call on it), or take the SDK from @leyyo/document-couchbase/sdk.',
        },
      );
    }
    return this._loaded;
  }
}

/** The Couchbase SDK of the driver, loaded when a store opens. */
export const couchbaseSdk: CouchbaseSdk = new CouchbaseSdkImpl();

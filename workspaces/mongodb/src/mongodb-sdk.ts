import { DeveloperError } from '@leyyo/core';
import type * as Mongodb from 'mongodb';

/** The MongoDB driver, `mongodb`. */
type MongodbModule = typeof Mongodb;

/**
 * The MongoDB driver (`mongodb`) of the store, loaded when a store opens (`await import(...)`): an application
 * whose store never opens never loads it, nor its connection pool code.
 */
interface MongodbSdk {
  /** The SDK, loaded on the first call; concurrent first calls share one load. */
  load(): Promise<MongodbModule>;
  /** The SDK once it was loaded, else `undefined`: no error of it can exist before. */
  readonly loaded: MongodbModule | undefined;
  /**
   * The SDK, for the code that runs once a store is open.
   * @throws {DeveloperError} `leyyo.document.mongodb.not-loaded` before a store opened.
   */
  get(): MongodbModule;
}

class MongodbSdkImpl implements MongodbSdk {
  private _loading: Promise<MongodbModule> | undefined;
  private _loaded: MongodbModule | undefined;

  get loaded(): MongodbModule | undefined {
    return this._loaded;
  }

  load(): Promise<MongodbModule> {
    this._loading ??= import('mongodb').then((m) => {
      this._loaded = m;
      return m;
    });
    return this._loading;
  }

  get(): MongodbModule {
    if (this._loaded === undefined) {
      throw new DeveloperError(
        'leyyo.document.mongodb.not-loaded',
        'The MongoDB driver is loaded when a MongoDB store opens',
        {
          hint: 'The store loads mongodb on the first open of a store; this code ran before any.',
          fix: 'Open the store first (await connect(), or a call on it), or take the driver from @leyyo/document-mongodb/sdk.',
        },
      );
    }
    return this._loaded;
  }
}

/** The MongoDB driver (`mongodb`) of the store, loaded when a store opens. */
export const mongodbSdk: MongodbSdk = new MongodbSdkImpl();

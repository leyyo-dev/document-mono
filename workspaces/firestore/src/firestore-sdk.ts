import { DeveloperError } from '@leyyo/core';
import type FirestoreModule from '@google-cloud/firestore';
import type FirestoreApiModule from '@google-cloud/firestore-api';

/** The Firestore SDK, `@google-cloud/firestore`. */
type Firestore = typeof FirestoreModule;
/** The Firestore Admin API, `@google-cloud/firestore-api`. */
type FirestoreApi = typeof FirestoreApiModule;

/**
 * The Firestore SDK of the driver, loaded when a store opens (`await import(...)`), and its Admin
 * API on the first index it creates: an application whose store never opens never loads them.
 * Both packages are CommonJS, so they are taken through their default export.
 */
interface FirestoreSdk {
  /** The SDK, loaded on the first call; concurrent first calls share one load. */
  load(): Promise<Firestore>;
  /** The SDK once it was loaded, else `undefined`: no error of it can exist before. */
  readonly loaded: Firestore | undefined;
  /**
   * The SDK, for the code that runs once a store is open.
   * @throws {DeveloperError} `leyyo.document.firestore.not-loaded` before a store opened.
   */
  get(): Firestore;
  /** The Admin API, loaded on the first call (the first index a store creates). */
  admin(): Promise<FirestoreApi>;
}

class FirestoreSdkImpl implements FirestoreSdk {
  private _loading: Promise<Firestore> | undefined;
  private _loaded: Firestore | undefined;
  private _admin: Promise<FirestoreApi> | undefined;

  get loaded(): Firestore | undefined {
    return this._loaded;
  }

  load(): Promise<Firestore> {
    this._loading ??= import('@google-cloud/firestore').then((m) => {
      this._loaded = m.default;
      return m.default;
    });
    return this._loading;
  }

  get(): Firestore {
    if (this._loaded === undefined) {
      throw new DeveloperError(
        'leyyo.document.firestore.not-loaded',
        'The Firestore SDK is loaded when a Firestore store opens',
        {
          hint: 'The driver loads @google-cloud/firestore on the first open of a store; this code ran before any.',
          fix: 'Open the store first (await connect(), or a call on it), or take the SDK from @leyyo/document-firestore/sdk.',
        },
      );
    }
    return this._loaded;
  }

  admin(): Promise<FirestoreApi> {
    this._admin ??= import('@google-cloud/firestore-api').then((m) => m.default);
    return this._admin;
  }
}

/** The Firestore SDK of the driver, loaded when a store opens. */
export const firestoreSdk: FirestoreSdk = new FirestoreSdkImpl();

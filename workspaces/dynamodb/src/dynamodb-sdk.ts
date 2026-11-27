import { DeveloperError } from '@leyyo/core';
import type * as ClientDynamodb from '@aws-sdk/client-dynamodb';
import type * as LibDynamodb from '@aws-sdk/lib-dynamodb';

/** The modules of the AWS SDK the driver uses. */
interface DynamodbModules {
  /** `@aws-sdk/client-dynamodb`: the low-level client, tables. */
  readonly client: typeof ClientDynamodb;
  /** `@aws-sdk/lib-dynamodb`: the document client and its commands. */
  readonly lib: typeof LibDynamodb;
}

/**
 * The AWS SDK of the driver, loaded when a store opens (`await import(...)`): an application whose
 * store never opens never loads it.
 */
interface DynamodbSdk {
  /** The SDK, loaded on the first call; concurrent first calls share one load. */
  load(): Promise<DynamodbModules>;
  /**
   * The SDK, for the code that runs once a store is open.
   * @throws {DeveloperError} `leyyo.document.dynamodb.not-loaded` before a store opened.
   */
  get(): DynamodbModules;
}

class DynamodbSdkImpl implements DynamodbSdk {
  private _loading: Promise<DynamodbModules> | undefined;
  private _loaded: DynamodbModules | undefined;

  load(): Promise<DynamodbModules> {
    this._loading ??= Promise.all([
      import('@aws-sdk/client-dynamodb'),
      import('@aws-sdk/lib-dynamodb'),
    ]).then(([client, lib]) => {
      this._loaded = { client, lib };
      return this._loaded;
    });
    return this._loading;
  }

  get(): DynamodbModules {
    if (this._loaded === undefined) {
      throw new DeveloperError(
        'leyyo.document.dynamodb.not-loaded',
        'The AWS SDK of DynamoDB is loaded when a DynamoDB store opens',
        {
          hint: 'The driver loads @aws-sdk/client-dynamodb and @aws-sdk/lib-dynamodb on the first open of a store; this code ran before any.',
          fix: 'Open the store first (await connect(), or a call on it), or take the SDK from @leyyo/document-dynamodb/sdk.',
        },
      );
    }
    return this._loaded;
  }
}

/** The AWS SDK of the driver, loaded when a store opens. */
export const dynamodbSdk: DynamodbSdk = new DynamodbSdkImpl();

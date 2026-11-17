import { Config, Field, Sealed, Secret } from '@leyyo/core';
import { documentLimits, type DocumentOptions } from '@leyyo/document';

/** The FQN of `DocumentCosmosConfig`, its token in `.configure(...)`. */
export const DOCUMENT_COSMOS_CONFIG = 'leyyo.document.cosmos.DocumentCosmosConfig';

/** The options of a Cosmos DB store. */
export interface DocumentCosmosOptions extends DocumentOptions {
  /** The account endpoint: `https://<account>.documents.azure.com:443/`. */
  readonly endpoint: string;
  /** The account key; leave it out for Entra ID credentials in `.native({ client })`. */
  readonly key?: string | undefined;
  /** The database of the containers. */
  readonly database: string;
  /** The container of every collection of the store; `documents` when missing. */
  readonly container?: string | undefined;
  /**
   * The longest wait for the answer of one request, in milliseconds (the SDK's
   * `connectionPolicy.requestTimeout`); `0` leaves the SDK's own default, since the SDK has no
   * "no limit". Without it, `requestTimeout` of `.native({ client })`, else
   * `DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS` (60000). A timed-out request is
   * `DocumentTimeoutError` (504).
   */
  readonly requestTimeoutMs?: number | undefined;
}

/**
 * The default of `requestTimeoutMs`: 60 seconds, the SDK's own value, kept as a field of the
 * config so it can be tuned. Cosmos DB answers a request in milliseconds; the ceiling only stops
 * waiting on a socket that never answers.
 */
export const DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * The config of a Cosmos DB store, `DOCUMENT_COSMOS_*`, read only when a store uses it
 * (`.configure(DOCUMENT_COSMOS_CONFIG)`). The Cosmos SDK reads no environment variable of its own,
 * so there are no aliases.
 */
@Config(DOCUMENT_COSMOS_CONFIG, {
  prefix: 'DOCUMENT_COSMOS',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentCosmosConfig implements DocumentCosmosOptions {
  /** `DOCUMENT_COSMOS_ENDPOINT`. */
  @Field('leyyo.core.PlainText') @Sealed() endpoint!: string;
  /** `DOCUMENT_COSMOS_KEY`. */
  @Field('leyyo.core.PlainText | undefined') @Secret() @Sealed() key: string | undefined;
  /** `DOCUMENT_COSMOS_DATABASE`. */
  @Field('leyyo.core.PlainText') @Sealed() database!: string;
  /** `DOCUMENT_COSMOS_CONTAINER`. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() container: string | undefined;
  /** `DOCUMENT_COSMOS_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined') scanLimit: number | undefined;
  /** `DOCUMENT_COSMOS_REQUEST_TIMEOUT_MS`: 60000 by default, `0` for the SDK's own. A tuning field. */
  @Field('leyyo.core.Integer') requestTimeoutMs = DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS;
}

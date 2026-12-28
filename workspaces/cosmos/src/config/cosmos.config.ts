import {
  Config,
  Field,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { documentLimits, type DocumentOptions } from '@leyyo/document';
import { azureCredentials, type AzureCredentialsOptions } from '@leyyo/cloud-azure';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `DocumentCosmosConfig`, its token in `.configure(...)`. */
export const DOCUMENT_COSMOS_CONFIG = FQN.of('DocumentCosmosConfig');

/**
 * The options of a Cosmos DB store: the account, its key or the Entra ID credentials of
 * `@leyyo/cloud-azure` (`DefaultAzureCredential` without either; the data-plane roles of Cosmos DB
 * cannot create databases or containers), and those of the store.
 */
export interface DocumentCosmosOptions extends DocumentOptions, AzureCredentialsOptions {
  /** The account endpoint: `https://<account>.documents.azure.com:443/`. */
  readonly endpoint: string;
  /** The account key; the Entra ID options without it, never both. */
  readonly key?: string | undefined;
  /** The database of the containers. */
  readonly database: string;
  /** The container of every collection of the store; `documents` when missing. */
  readonly container?: string | undefined;
  /**
   * The longest a whole call may take, in milliseconds, the SDK's requests, retries and waits
   * together; `0` for no limit of the call (one request keeps the SDK's own). Without it,
   * `requestTimeout` of `.native({ client })`, else `DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS`
   * (60000). A call that runs out is `DocumentTimeoutError` (504).
   */
  readonly requestTimeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the `endpoint` must be `https://` with the certificate verified unless
   * the store has `insecure: { reason }`, which lets `http://` or an agent with
   * `rejectUnauthorized: false` through.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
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
 * so there are no aliases. The Entra ID fields come from `@leyyo/cloud-azure` (`_TENANT_ID`,
 * `_CLIENT_ID`, `_CLIENT_SECRET`, `_CLIENT_CERTIFICATE_PATH`, `_CLIENT_CERTIFICATE_PASSWORD`,
 * `_FEDERATED_TOKEN_FILE`, `_MANAGED_IDENTITY_CLIENT_ID`, `_AUTHORITY_HOST`).
 *
 * A limit without a key stays missing here, so `.native(...)` is asked before its default.
 */
@Config(DOCUMENT_COSMOS_CONFIG, {
  prefix: 'DOCUMENT_COSMOS',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentCosmosConfig
  extends azureCredentials.fieldsOf(Object)
  implements DocumentCosmosOptions
{
  /** `DOCUMENT_COSMOS_ENDPOINT`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  endpoint!: string;
  /** `DOCUMENT_COSMOS_KEY`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  key: string | undefined;
  /** `DOCUMENT_COSMOS_DATABASE`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  database!: string;
  /** `DOCUMENT_COSMOS_CONTAINER`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  container: string | undefined;
  /** `DOCUMENT_COSMOS_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined')
  scanLimit: number | undefined;
  /**
   * `DOCUMENT_COSMOS_EAGER`: the store opens at start; off when missing (it opens on its first
   * call). `DOCUMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `DOCUMENT_COSMOS_REQUEST_TIMEOUT_MS`: 60000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  requestTimeoutMs: number | undefined;
  /** `DOCUMENT_COSMOS_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
}

import {
  Alias,
  Config,
  Field,
  Sealed,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { documentLimits, type DocumentOptions } from '@leyyo/document';
import { gcpCredentials, type GcpCredentialsOptions } from '@leyyo/cloud-gcp';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `DocumentFirestoreConfig`, its token in `.configure(...)`. */
export const DOCUMENT_FIRESTORE_CONFIG = FQN.of('DocumentFirestoreConfig');

/**
 * The options of a Firestore store: the project and the credentials of `@leyyo/cloud-gcp` (a
 * credentials JSON, a service account to act as; Application Default Credentials without them),
 * and those of Firestore. Credentials of `.native({ credentials, authClient, ... })` win.
 */
export interface DocumentFirestoreOptions extends DocumentOptions, GcpCredentialsOptions {
  /** The database; `(default)` when missing. */
  readonly databaseId?: string | undefined;
  /** `host:port` of the Firestore emulator, for local runs. */
  readonly emulatorHost?: string | undefined;
  /**
   * The longest wait for the read that opens the store and for `ping()`, in milliseconds; `0`
   * leaves it to the client, whose retries can take minutes.
   * `DOCUMENT_FIRESTORE_DEFAULT_PING_TIMEOUT_MS` (10000) when missing.
   */
  readonly pingTimeoutMs?: number | undefined;
  /**
   * The longest wait for one call of a collection (a read, a write, a query, a count, a group, an
   * increment), in milliseconds; `0` leaves it to the client's own deadlines and retries (60 s for
   * a key, 5 min for a query). `DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS` (60000) when
   * missing. A call that runs out of it is `DocumentTimeoutError` (504), with `isAmbiguous` for a
   * write, which may still happen on the server. The work of `transaction(...)` and a streamed
   * scan are not bounded by it.
   */
  readonly requestTimeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the emulator (`emulatorHost`, plain text) is refused unless the store has
   * `insecure: { reason }`.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The default of `pingTimeoutMs`: 10 seconds. The client retries a read with backoff for up to
 * minutes; a health check and an open only need to know that the store answers.
 */
export const DOCUMENT_FIRESTORE_DEFAULT_PING_TIMEOUT_MS = 10_000;

/**
 * The default of `requestTimeoutMs`: 60 seconds, the client's own deadline of a call on a key. A
 * ceiling only: it stops a caller from waiting through the client's retries on a server that never
 * answers.
 */
export const DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/**
 * The config of a Firestore store, `DOCUMENT_FIRESTORE_*`, read only when a store uses it
 * (`.configure(DOCUMENT_FIRESTORE_CONFIG)`). The client's own variables are aliases:
 * `GOOGLE_CLOUD_PROJECT` and `FIRESTORE_EMULATOR_HOST`. The credential fields come from
 * `@leyyo/cloud-gcp` (`_PROJECT_ID` or `GOOGLE_CLOUD_PROJECT`, `_CREDENTIALS_JSON`,
 * `_IMPERSONATE_SERVICE_ACCOUNT`).
 */
@Config(DOCUMENT_FIRESTORE_CONFIG, {
  prefix: 'DOCUMENT_FIRESTORE',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentFirestoreConfig
  extends gcpCredentials.fieldsOf(Object)
  implements DocumentFirestoreOptions
{
  /** `DOCUMENT_FIRESTORE_DATABASE_ID`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  databaseId: string | undefined;
  /** `DOCUMENT_FIRESTORE_EMULATOR_HOST`, or `FIRESTORE_EMULATOR_HOST`. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('FIRESTORE_EMULATOR_HOST')
  @Sealed()
  emulatorHost: string | undefined;
  /** `DOCUMENT_FIRESTORE_PING_TIMEOUT_MS`. */
  @Field('leyyo.core.Integer | undefined')
  pingTimeoutMs: number | undefined;
  /** `DOCUMENT_FIRESTORE_REQUEST_TIMEOUT_MS`: 60000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer')
  requestTimeoutMs = DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS;
  /** `DOCUMENT_FIRESTORE_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined')
  scanLimit: number | undefined;
  /**
   * `DOCUMENT_FIRESTORE_EAGER`: the store opens at start; off when missing (it opens on its first
   * call). `DOCUMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `DOCUMENT_FIRESTORE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
}

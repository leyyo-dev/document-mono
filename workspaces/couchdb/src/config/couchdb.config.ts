import {
  Config,
  Field,
  Sealed,
  Secret,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { documentLimits, type DocumentOptions } from '@leyyo/document';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `DocumentCouchdbConfig`, its token in `.configure(...)`. */
export const DOCUMENT_COUCHDB_CONFIG = FQN.of('DocumentCouchdbConfig');

/**
 * The default of `requestTimeoutMs`: 60 seconds, a ceiling that only stops a call from waiting
 * forever on a server that never answers (the leyyo `dsr.10.3` rule). CouchDB answers a key in
 * milliseconds and a Mango page in well under it.
 */
export const DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** The options of a CouchDB store. */
export interface DocumentCouchdbOptions extends DocumentOptions {
  /**
   * The address of the server: `https://couchdb.example:6984`, with the path of a proxy in front
   * of it when there is one (`https://example.com/couchdb`); never credentials in it.
   */
  readonly url: string;
  /** The user of Basic auth; anonymous without it. */
  readonly username?: string | undefined;
  /** The password of the user. */
  readonly password?: string | undefined;
  /** The database of every collection of the store (lowercase: `^[a-z][a-z0-9_$()+/-]*$`). */
  readonly database: string;
  /**
   * The longest wait for one request, its answer read too, in milliseconds; `0` for no limit.
   * `DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS` (60000) when missing. A request that runs out
   * is `DocumentTimeoutError` (504); a write that ran out may still have happened
   * (`isAmbiguous: true` in its params).
   */
  readonly requestTimeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the
   * `url` must be `https://` unless the store has `insecure: { reason }`. The reason is required
   * in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The config of a CouchDB store, `DOCUMENT_COUCHDB_*`, read only when a store uses it
 * (`.configure(DOCUMENT_COUCHDB_CONFIG)`). `nano` reads no environment variable of its own
 * (`COUCHDB_USER` and `COUCHDB_PASSWORD` belong to the server's image), so there are no aliases.
 */
@Config(DOCUMENT_COUCHDB_CONFIG, {
  prefix: 'DOCUMENT_COUCHDB',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentCouchdbConfig implements DocumentCouchdbOptions {
  /** `DOCUMENT_COUCHDB_URL`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  url!: string;
  /** `DOCUMENT_COUCHDB_USERNAME`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  username: string | undefined;
  /** `DOCUMENT_COUCHDB_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `DOCUMENT_COUCHDB_DATABASE`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  database!: string;
  /** `DOCUMENT_COUCHDB_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined')
  scanLimit: number | undefined;
  /**
   * `DOCUMENT_COUCHDB_EAGER`: the store opens at start; off when missing (it opens on its first
   * call). `DOCUMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /**
   * `DOCUMENT_COUCHDB_REQUEST_TIMEOUT_MS`: 60000 by default, `0` for no limit. A tuning field.
   */
  @Field('leyyo.core.Integer')
  requestTimeoutMs = DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS;
  /** `DOCUMENT_COUCHDB_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
}

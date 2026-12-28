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

/** The FQN of `DocumentCouchbaseConfig`, its token in `.configure(...)`. */
export const DOCUMENT_COUCHBASE_CONFIG = FQN.of('DocumentCouchbaseConfig');

/** The options of a Couchbase store. */
export interface DocumentCouchbaseOptions extends DocumentOptions {
  /** The connection string: `couchbase://host` or `couchbases://host`. */
  readonly url: string;
  /** The user. */
  readonly username: string;
  /** The password of the user. */
  readonly password?: string | undefined;
  /** The bucket of the collections. */
  readonly bucket: string;
  /** The scope of the collections; `_default` when missing. */
  readonly scope?: string | undefined;
  /**
   * The longest wait for a key-value operation, in milliseconds (the SDK's
   * `timeouts.kvTimeout`); `0` leaves the SDK's own default (2.5 s), since the SDK has no "no
   * limit". Without it, `timeouts.kvTimeout` of `.native(...)`, else
   * `DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS` (10000).
   */
  readonly kvTimeoutMs?: number | undefined;
  /**
   * The longest wait for a query, in milliseconds (the SDK's `timeouts.queryTimeout`); `0`
   * leaves the SDK's own default (75 s). Without it, `timeouts.queryTimeout` of `.native(...)`,
   * else `DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS` (300000).
   */
  readonly queryTimeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the `url` must be `couchbases://` with the certificate verified unless
   * the store has `insecure: { reason }`, which lets `couchbase://` or `tls_verify=none` through.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The default of `kvTimeoutMs`: 10 seconds, above the SDK's 2.5 s, so a busy moment never cuts a
 * read or write short; it only stops waiting on a node that never answers.
 */
export const DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS = 10_000;

/** The default of `queryTimeoutMs`: 5 minutes, the ceiling of a statement in the other stores. */
export const DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS = 300_000;

/**
 * The config of a Couchbase store, `DOCUMENT_COUCHBASE_*`, read only when a store uses it
 * (`.configure(DOCUMENT_COUCHBASE_CONFIG)`). The Couchbase SDK reads no environment variable of its
 * own, so there are no aliases.
 *
 * A limit without a key stays missing here, so `.native(...)` is asked before its default.
 */
@Config(DOCUMENT_COUCHBASE_CONFIG, {
  prefix: 'DOCUMENT_COUCHBASE',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentCouchbaseConfig implements DocumentCouchbaseOptions {
  /** `DOCUMENT_COUCHBASE_URL`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  url!: string;
  /** `DOCUMENT_COUCHBASE_USERNAME`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  username!: string;
  /** `DOCUMENT_COUCHBASE_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `DOCUMENT_COUCHBASE_BUCKET`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  bucket!: string;
  /** `DOCUMENT_COUCHBASE_SCOPE`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  scope = '_default';
  /** `DOCUMENT_COUCHBASE_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined')
  scanLimit: number | undefined;
  /**
   * `DOCUMENT_COUCHBASE_EAGER`: the store opens at start; off when missing (it opens on its first
   * call). `DOCUMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `DOCUMENT_COUCHBASE_KV_TIMEOUT_MS`: 10000 by default, `0` for the SDK's own. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  kvTimeoutMs: number | undefined;
  /** `DOCUMENT_COUCHBASE_QUERY_TIMEOUT_MS`: 300000 by default, `0` for the SDK's own. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /** `DOCUMENT_COUCHBASE_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
}

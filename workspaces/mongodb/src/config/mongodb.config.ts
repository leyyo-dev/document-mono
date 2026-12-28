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

/** The FQN of `DocumentMongodbConfig`, its token in `.configure(...)`. */
export const DOCUMENT_MONGODB_CONFIG = FQN.of('DocumentMongodbConfig');

/** The options of a MongoDB store. */
export interface DocumentMongodbOptions extends DocumentOptions {
  /** The connection string: `mongodb://host` or `mongodb+srv://host`; it may hold credentials. */
  readonly url: string;
  /** The database of the collections. */
  readonly database: string;
  /** The user, when the URL has none and `.native({ auth })` gives none. */
  readonly username?: string | undefined;
  /** The password of the user. */
  readonly password?: string | undefined;
  /**
   * The longest wait for the server to send or receive on a socket, in milliseconds (the
   * driver's `socketTimeoutMS`); `0` turns it off. Without it, `socketTimeoutMS` of
   * `.native(...)`, else `DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS` (300000). An operation
   * that runs out of it is `DocumentTimeoutError` (504). The driver of MongoDB 7 has no limit of
   * a whole operation (`timeoutMS` has no effect); this one bounds every wait for the server.
   */
  readonly socketTimeoutMs?: number | undefined;
  /**
   * The longest wait for a free connection of the pool, in milliseconds (the driver's
   * `waitQueueTimeoutMS`); `0` turns it off. Without it, `waitQueueTimeoutMS` of `.native(...)`,
   * else `DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS` (10000). A caller that runs out of it gets
   * `DocumentTimeoutError` (504).
   */
  readonly acquireTimeoutMs?: number | undefined;
  /**
   * The longest time the server works on a query (a find, a count, a group), in milliseconds,
   * sent with it as `maxTimeMS`: the server stops the query itself once it passed, so a caller
   * that gave up never leaves it running there. `0` sends none. Without it, the socket limit
   * (`socketTimeoutMs`, else `socketTimeoutMS` of `.native(...)`, else 300000), less 500 ms when it
   * is above 5 s, so the server ends the query before the socket gives up on it. A query that runs
   * out of it is `DocumentTimeoutError` (504).
   */
  readonly queryTimeoutMs?: number | undefined;
  /**
   * The longest a write of a document may take, the driver's own second try included, in
   * milliseconds; also sent as `maxTimeMS`. `0` leaves it to the socket limit, waited for twice.
   * Without it `DOCUMENT_MONGODB_DEFAULT_WRITE_TIMEOUT_MS` (30000). A write that runs out of it is
   * `DocumentTimeoutError` (504) with `isAmbiguous: true`: it may have happened. An index is not a
   * write of a document; `ensureIndex` waits up to the socket limit.
   */
  readonly writeTimeoutMs?: number | undefined;
  /**
   * The longest wait for a connection to open, in milliseconds (the driver's `connectTimeoutMS`);
   * `0` turns it off. Without it, `connectTimeoutMS` of `.native(...)`, else
   * `DOCUMENT_MONGODB_DEFAULT_CONNECT_TIMEOUT_MS` (10000).
   */
  readonly connectTimeoutMs?: number | undefined;
  /**
   * The longest wait for a server that takes the call, in milliseconds (the driver's
   * `serverSelectionTimeoutMS`): at open, and for a call while a new primary is elected. Without
   * it, `serverSelectionTimeoutMS` of `.native(...)`, else
   * `DOCUMENT_MONGODB_DEFAULT_SERVER_SELECTION_TIMEOUT_MS` (20000): above an election (about 12 s),
   * and below the 30 s an open may take (`CONNECTIONS_OPEN_TIMEOUT_MS`), so its error says why.
   */
  readonly serverSelectionTimeoutMs?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback the `url` must ask for TLS (`mongodb+srv://`, or `tls=true`) with the
   * certificate verified unless the store has `insecure: { reason }`, which lets a plain URL or
   * `tlsAllowInvalidCertificates` through.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/**
 * The default of `socketTimeoutMs`: 5 minutes. A ceiling that only stops an operation on a socket
 * that never answers from waiting until TCP gives up; a server answers far sooner, also to a long
 * query.
 */
export const DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS = 300_000;

/** The default of `acquireTimeoutMs`: 10 seconds, the pool wait of the SQL drivers. */
export const DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000;

/** The default of `writeTimeoutMs`: 30 seconds, for a write of one document. */
export const DOCUMENT_MONGODB_DEFAULT_WRITE_TIMEOUT_MS = 30_000;

/** The default of `connectTimeoutMs`: 10 seconds. */
export const DOCUMENT_MONGODB_DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** The default of `serverSelectionTimeoutMs`: 20 seconds. */
export const DOCUMENT_MONGODB_DEFAULT_SERVER_SELECTION_TIMEOUT_MS = 20_000;

/**
 * The config of a MongoDB store, `DOCUMENT_MONGODB_*`, read only when a store uses it
 * (`.configure(DOCUMENT_MONGODB_CONFIG)`). The MongoDB driver reads no environment variable of its
 * own, so there are no aliases.
 *
 * A limit without a key stays missing here, so `.native(...)` and the URL are asked before its
 * default.
 */
@Config(DOCUMENT_MONGODB_CONFIG, {
  prefix: 'DOCUMENT_MONGODB',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentMongodbConfig implements DocumentMongodbOptions {
  /** `DOCUMENT_MONGODB_URL` (a secret: it may hold credentials). */
  @Field('leyyo.core.PlainText')
  @Secret()
  @Sealed()
  url!: string;
  /** `DOCUMENT_MONGODB_DATABASE`. */
  @Field('leyyo.core.PlainText')
  @Sealed()
  database!: string;
  /** `DOCUMENT_MONGODB_USERNAME`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  username: string | undefined;
  /** `DOCUMENT_MONGODB_PASSWORD`. */
  @Field('leyyo.core.PlainText | undefined')
  @Secret()
  @Sealed()
  password: string | undefined;
  /** `DOCUMENT_MONGODB_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined')
  scanLimit: number | undefined;
  /**
   * `DOCUMENT_MONGODB_EAGER`: the store opens at start; off when missing (it opens on its first
   * call). `DOCUMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `DOCUMENT_MONGODB_SOCKET_TIMEOUT_MS`: 300000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  socketTimeoutMs: number | undefined;
  /** `DOCUMENT_MONGODB_ACQUIRE_TIMEOUT_MS`: 10000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  acquireTimeoutMs: number | undefined;
  /**
   * `DOCUMENT_MONGODB_QUERY_TIMEOUT_MS`: from the socket limit when missing, `0` for none. A
   * tuning field.
   */
  @Field('leyyo.core.Integer | undefined')
  queryTimeoutMs: number | undefined;
  /** `DOCUMENT_MONGODB_WRITE_TIMEOUT_MS`: 30000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer')
  writeTimeoutMs = DOCUMENT_MONGODB_DEFAULT_WRITE_TIMEOUT_MS;
  /** `DOCUMENT_MONGODB_CONNECT_TIMEOUT_MS`: 10000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  connectTimeoutMs: number | undefined;
  /** `DOCUMENT_MONGODB_SERVER_SELECTION_TIMEOUT_MS`: 20000 by default. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  serverSelectionTimeoutMs: number | undefined;
  /** `DOCUMENT_MONGODB_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
}

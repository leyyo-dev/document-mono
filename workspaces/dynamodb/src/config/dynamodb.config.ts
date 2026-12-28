import {
  Alias,
  Config,
  Field,
  Sealed,
  TransportInsecureConfig,
  type TransportInsecure,
} from '@leyyo/core';
import { documentLimits, type DocumentOptions } from '@leyyo/document';
import { awsCredentials, type AwsCredentialsOptions } from '@leyyo/cloud-aws';
import { FQN } from '../leyyo/namespace.ts';

/** The FQN of `DocumentDynamodbConfig`, its token in `.configure(...)`. */
export const DOCUMENT_DYNAMODB_CONFIG = FQN.of('DocumentDynamodbConfig');

/**
 * The options of a DynamoDB store: the region and the credentials of `@leyyo/cloud-aws` (keys,
 * profile, role, web identity; the default chain of the AWS SDK without them), and those of
 * DynamoDB. A credential provider of `.native({ credentials })` is used when the options name none.
 */
export interface DocumentDynamodbOptions extends DocumentOptions, AwsCredentialsOptions {
  /** Another endpoint, e.g. DynamoDB Local. */
  readonly endpoint?: string | undefined;
  /** Put before every collection's table name; none when missing. */
  readonly tablePrefix?: string | undefined;
  /**
   * The longest wait for a socket to connect, in milliseconds; `0` leaves it to the system.
   * `DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS` (5000) when missing.
   */
  readonly connectTimeoutMs?: number | undefined;
  /**
   * The longest wait for the answer of one request (each try of the SDK's retries), in
   * milliseconds; `0` leaves it to the SDK's socket timeout (5 minutes of inactivity).
   * `DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS` (30000) when missing.
   */
  readonly requestTimeoutMs?: number | undefined;
  /**
   * The longest one call of the SDK may take, all its tries and the waits between them included, in
   * milliseconds; `0` leaves it to `requestTimeoutMs` and `maxAttempts`. A call that runs out of it
   * is `DocumentTimeoutError` (504), a write with `isAmbiguous: true`.
   * `DOCUMENT_DYNAMODB_DEFAULT_CALL_TIMEOUT_MS` (60000) when missing.
   */
  readonly callTimeoutMs?: number | undefined;
  /**
   * The longest a query, a count or a scan goes on asking for further pages, in milliseconds; `0`
   * for no limit. It also ends at the deadline of its call. Past either it is
   * `DocumentTimeoutError` (504). `DOCUMENT_DYNAMODB_DEFAULT_QUERY_TIMEOUT_MS` (300000) when
   * missing.
   */
  readonly queryTimeoutMs?: number | undefined;
  /**
   * The longest `ensureIndex` waits for a global secondary index to become active, in
   * milliseconds; DynamoDB builds one from the whole table, which takes minutes on a large one.
   * Past it the call fails with `DocumentTimeoutError`, and calling it again goes on waiting; `0`
   * waits without a limit. `DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS` (600000, 10 minutes) when
   * missing.
   */
  readonly indexWaitMs?: number | undefined;
  /**
   * How long the store keeps what it read of a table's indexes (`DescribeTable`), in
   * milliseconds: a process learns an index made by another one within this time, and `0` reads
   * them on every call. A new index is filled only once this time and the allowance for a write
   * under way (the same again, at most 5 s) have passed since `ensureIndex` first saw it, so
   * `ensureIndex` of a new index takes at least that long; every process that writes a table runs
   * with the same value. `DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS` (60000) when missing.
   */
  readonly indexRefreshMs?: number | undefined;
  /**
   * The segments of the table that a fill of the indexes (`ensureIndex` of a new index,
   * `fillIndexes()`) scans and writes at once, from 1 to
   * `DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT` (64); each has one request under way. More
   * fill a large table faster and use more of its capacity at once.
   * `DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT` (8) when missing.
   */
  readonly indexFillSegmentCount?: number | undefined;
  /**
   * The exception from the transport policy of `@leyyo/core` (common-1660): off loopback an `http://` `endpoint` is refused unless the store has
   * `insecure: { reason }`.
   * The reason is required in `staging` and `production`.
   */
  readonly insecure?: TransportInsecure | undefined;
}

/** The default of `callTimeoutMs`: 60 seconds. */
export const DOCUMENT_DYNAMODB_DEFAULT_CALL_TIMEOUT_MS = 60_000;

/** The default of `queryTimeoutMs`: 5 minutes, the ceiling of a query in the other stores. */
export const DOCUMENT_DYNAMODB_DEFAULT_QUERY_TIMEOUT_MS = 300_000;

/** The default of `connectTimeoutMs`: 5 seconds. */
export const DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS = 5000;

/**
 * The default of `requestTimeoutMs`: 30 seconds. DynamoDB answers a request in milliseconds and a
 * page of a scan is at most 1 MB; the ceiling only stops waiting on a socket that will never
 * answer.
 */
export const DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** The default of `indexWaitMs`: 10 minutes. */
export const DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS = 600_000;

/** The default of `indexRefreshMs`: 1 minute. */
export const DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS = 60_000;

/** The default of `indexFillSegmentCount`: 8 segments of a table at once. */
export const DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT = 8;

/** The most `indexFillSegmentCount` takes: 64 segments at once. */
export const DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT = 64;

/**
 * The longest allowance for a write that was under way when a new index settles, on top of
 * `indexRefreshMs`: 5 seconds. A write that takes longer writes its copies again itself.
 */
export const DOCUMENT_DYNAMODB_MAX_INDEX_WRITE_GRACE_MS = 5000;

/**
 * The config of a DynamoDB store, `DOCUMENT_DYNAMODB_*`, read only when a store uses it
 * (`.configure(DOCUMENT_DYNAMODB_CONFIG)`). The credential fields come from `@leyyo/cloud-aws`
 * (`DOCUMENT_DYNAMODB_REGION` or `AWS_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`,
 * `_SESSION_TOKEN`, `_PROFILE`, `_ROLE_ARN`, `_ROLE_SESSION_NAME`, `_EXTERNAL_ID`,
 * `_WEB_IDENTITY_TOKEN_FILE`). The endpoint falls back to `AWS_ENDPOINT_URL_DYNAMODB` or
 * `AWS_ENDPOINT_URL`.
 *
 * A limit without a key stays missing here, so `.native(...)` is asked before its default.
 */
@Config(DOCUMENT_DYNAMODB_CONFIG, {
  prefix: 'DOCUMENT_DYNAMODB',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentDynamodbConfig
  extends awsCredentials.fieldsOf(Object)
  implements DocumentDynamodbOptions
{
  /** `DOCUMENT_DYNAMODB_ENDPOINT`, or `AWS_ENDPOINT_URL_DYNAMODB`, `AWS_ENDPOINT_URL`. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('AWS_ENDPOINT_URL_DYNAMODB', 'AWS_ENDPOINT_URL')
  @Sealed()
  endpoint: string | undefined;
  /** `DOCUMENT_DYNAMODB_TABLE_PREFIX`. */
  @Field('leyyo.core.PlainText | undefined')
  @Sealed()
  tablePrefix: string | undefined;
  /** `DOCUMENT_DYNAMODB_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined')
  scanLimit: number | undefined;
  /**
   * `DOCUMENT_DYNAMODB_EAGER`: the store opens at start; off when missing (it opens on its first
   * call). `DOCUMENT_EAGER` wins over it.
   */
  @Field('boolean | undefined')
  eager: boolean | undefined;
  /** `DOCUMENT_DYNAMODB_CONNECT_TIMEOUT_MS`: 5000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  connectTimeoutMs: number | undefined;
  /** `DOCUMENT_DYNAMODB_REQUEST_TIMEOUT_MS`: 30000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer | undefined')
  requestTimeoutMs: number | undefined;
  /** `DOCUMENT_DYNAMODB_CALL_TIMEOUT_MS`: 60000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer')
  callTimeoutMs = DOCUMENT_DYNAMODB_DEFAULT_CALL_TIMEOUT_MS;
  /** `DOCUMENT_DYNAMODB_QUERY_TIMEOUT_MS`: 300000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer')
  queryTimeoutMs = DOCUMENT_DYNAMODB_DEFAULT_QUERY_TIMEOUT_MS;
  /**
   * `DOCUMENT_DYNAMODB_INDEX_WAIT_MS`: 600000 by default, `0` for no limit. A tuning field.
   */
  @Field('leyyo.core.Integer')
  indexWaitMs = DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS;
  /**
   * `DOCUMENT_DYNAMODB_INDEX_REFRESH_MS`: 60000 by default, `0` to read the indexes on every call.
   * The same in every process that writes a table. A tuning field.
   */
  @Field('leyyo.core.Integer')
  indexRefreshMs = DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS;
  /** `DOCUMENT_DYNAMODB_INDEX_FILL_SEGMENT_COUNT`: 8 by default, 1 to 64. A tuning field. */
  @Field('leyyo.core.Integer')
  indexFillSegmentCount = DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT;
  /** `DOCUMENT_DYNAMODB_INSECURE_REASON`: the exception from the transport policy, with its reason. */
  @Field(TransportInsecureConfig)
  @Sealed()
  insecure!: TransportInsecureConfig;
}

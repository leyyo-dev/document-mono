import { Alias, Config, Field, Sealed } from '@leyyo/core';
import { documentLimits, type DocumentOptions } from '@leyyo/document';

/** The FQN of `DocumentDynamodbConfig`, its token in `.configure(...)`. */
export const DOCUMENT_DYNAMODB_CONFIG = 'leyyo.document.dynamodb.DocumentDynamodbConfig';

/**
 * The options of a DynamoDB store. Credentials come from the default chain of the AWS SDK or from
 * `.native({ credentials })`.
 */
export interface DocumentDynamodbOptions extends DocumentOptions {
  /** The AWS region; the SDK's default when missing. */
  readonly region?: string | undefined;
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
}

/** The default of `connectTimeoutMs`: 5 seconds. */
export const DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS = 5000;

/**
 * The default of `requestTimeoutMs`: 30 seconds. DynamoDB answers a request in milliseconds and a
 * page of a scan is at most 1 MB; the ceiling only stops waiting on a socket that will never
 * answer.
 */
export const DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * The config of a DynamoDB store, `DOCUMENT_DYNAMODB_*`, read only when a store uses it
 * (`.configure(DOCUMENT_DYNAMODB_CONFIG)`). The AWS SDK's own variables are aliases: `AWS_REGION`,
 * and `AWS_ENDPOINT_URL_DYNAMODB` or `AWS_ENDPOINT_URL`.
 */
@Config(DOCUMENT_DYNAMODB_CONFIG, {
  prefix: 'DOCUMENT_DYNAMODB',
  onDemand: true,
  validate: (values) => documentLimits.check(values),
})
export class DocumentDynamodbConfig implements DocumentDynamodbOptions {
  /** `DOCUMENT_DYNAMODB_REGION`, or `AWS_REGION`. */
  @Field('leyyo.core.PlainText | undefined') @Alias('AWS_REGION') @Sealed() region:
    string | undefined;
  /** `DOCUMENT_DYNAMODB_ENDPOINT`, or `AWS_ENDPOINT_URL_DYNAMODB`, `AWS_ENDPOINT_URL`. */
  @Field('leyyo.core.PlainText | undefined')
  @Alias('AWS_ENDPOINT_URL_DYNAMODB', 'AWS_ENDPOINT_URL')
  @Sealed()
  endpoint: string | undefined;
  /** `DOCUMENT_DYNAMODB_TABLE_PREFIX`. */
  @Field('leyyo.core.PlainText | undefined') @Sealed() tablePrefix: string | undefined;
  /** `DOCUMENT_DYNAMODB_SCAN_LIMIT`. */
  @Field('leyyo.core.Integer | undefined') scanLimit: number | undefined;
  /** `DOCUMENT_DYNAMODB_CONNECT_TIMEOUT_MS`: 5000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer') connectTimeoutMs = DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS;
  /** `DOCUMENT_DYNAMODB_REQUEST_TIMEOUT_MS`: 30000 by default, `0` for none. A tuning field. */
  @Field('leyyo.core.Integer') requestTimeoutMs = DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS;
}

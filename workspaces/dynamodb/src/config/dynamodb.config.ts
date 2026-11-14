import { Alias, Config, Field, Sealed } from '@leyyo/core';
import type { DocumentOptions } from '@leyyo/document';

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
}

/**
 * The config of a DynamoDB store, `DOCUMENT_DYNAMODB_*`, read only when a store uses it
 * (`.configure(DOCUMENT_DYNAMODB_CONFIG)`). The AWS SDK's own variables are aliases: `AWS_REGION`,
 * and `AWS_ENDPOINT_URL_DYNAMODB` or `AWS_ENDPOINT_URL`.
 */
@Config(DOCUMENT_DYNAMODB_CONFIG, { prefix: 'DOCUMENT_DYNAMODB', onDemand: true })
export class DocumentDynamodbConfig implements DocumentDynamodbOptions {
  /** `DOCUMENT_DYNAMODB_REGION`, or `AWS_REGION`. */
  @Field('text | undefined') @Alias('AWS_REGION') @Sealed() region: string | undefined;
  /** `DOCUMENT_DYNAMODB_ENDPOINT`, or `AWS_ENDPOINT_URL_DYNAMODB`, `AWS_ENDPOINT_URL`. */
  @Field('text | undefined')
  @Alias('AWS_ENDPOINT_URL_DYNAMODB', 'AWS_ENDPOINT_URL')
  @Sealed()
  endpoint: string | undefined;
  /** `DOCUMENT_DYNAMODB_TABLE_PREFIX`. */
  @Field('text | undefined') @Sealed() tablePrefix: string | undefined;
  /** `DOCUMENT_DYNAMODB_SCAN_LIMIT`. */
  @Field('integer | undefined') scanLimit: number | undefined;
}

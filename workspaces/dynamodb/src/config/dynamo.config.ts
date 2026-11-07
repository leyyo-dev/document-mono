import { Config, Field } from '@leyyo/core';

/**
 * Settings of the DynamoDB store (`DYNAMODB_*`). Each value may also be given in code through
 * `.dynamo({ ... })`; a second store reads its own section (`forkConfig`) and passes it there.
 * Credentials come from the default chain of the AWS SDK or from the settings in code.
 */
@Config('leyyo.document.dynamodb.DynamoConfig', { prefix: 'DYNAMODB' })
export class DynamoConfig {
  /** The AWS region (`DYNAMODB_REGION`); the SDK's default when missing. */
  @Field('text | undefined') region: string | undefined;
  /** Another endpoint, e.g. DynamoDB Local (`DYNAMODB_ENDPOINT`). */
  @Field('text | undefined') endpoint: string | undefined;
  /** Put before every collection's table name (`DYNAMODB_TABLE_PREFIX`). */
  @Field('text') tablePrefix = '';
}

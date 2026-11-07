import './guard.ts';

export { DynamoConfig } from './config/dynamo.config.ts';
export {
  DynamoCollection,
  DynamoSetup,
  DynamoStore,
  type DynamoOptions,
  type DynamoSetupOptions,
} from './dynamodb.ts';
// The only DynamoDB SDK of the process; applications import it from here.
export * as dynamodb from '@aws-sdk/client-dynamodb';
export * as dynamodbDocument from '@aws-sdk/lib-dynamodb';

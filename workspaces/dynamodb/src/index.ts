import './guard.ts';

export {
  DOCUMENT_DYNAMODB_CONFIG,
  DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentDynamodbConfig,
  type DocumentDynamodbOptions,
} from './config/dynamodb.config.ts';
export { DocumentDynamodb, DocumentDynamodbSetup, DynamoCollection } from './dynamodb.ts';
// The only DynamoDB SDK of the process; applications import it from here.
export * as dynamodb from '@aws-sdk/client-dynamodb';
export * as dynamodbDocument from '@aws-sdk/lib-dynamodb';

import './guard.ts';

export {
  DOCUMENT_DYNAMODB_CONFIG,
  DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentDynamodbConfig,
  type DocumentDynamodbOptions,
} from './config/dynamodb.config.ts';
export { DocumentDynamodb, DocumentDynamodbSetup, DynamoCollection } from './dynamodb.ts';
export {
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS,
} from './table-indexes.ts';
// The AWS SDK is not re-exported here: importing the driver loads none. It comes from
// `@leyyo/document-dynamodb/sdk`.

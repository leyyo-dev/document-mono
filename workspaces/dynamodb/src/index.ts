import './leyyo/guard.ts';

export {
  DOCUMENT_DYNAMODB_CONFIG,
  DOCUMENT_DYNAMODB_DEFAULT_CALL_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_FILL_SEGMENT_COUNT,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_REFRESH_MS,
  DOCUMENT_DYNAMODB_DEFAULT_INDEX_WAIT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_QUERY_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_DEFAULT_REQUEST_TIMEOUT_MS,
  DOCUMENT_DYNAMODB_MAX_INDEX_FILL_SEGMENT_COUNT,
  DOCUMENT_DYNAMODB_MAX_INDEX_WRITE_GRACE_MS,
  DocumentDynamodbConfig,
  type DocumentDynamodbOptions,
} from './config/dynamodb.config.ts';
export { DocumentDynamodb, DocumentDynamodbSetup, DynamoCollection } from './dynamodb.ts';
// The AWS SDK is not re-exported here: importing the driver loads none. It comes from
// `@leyyo/document-dynamodb/sdk`.

import './leyyo/guard.ts';

export {
  DOCUMENT_MONGODB_CONFIG,
  DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_CONNECT_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_SERVER_SELECTION_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_WRITE_TIMEOUT_MS,
  DocumentMongodbConfig,
  type DocumentMongodbOptions,
} from './config/mongodb.config.ts';
export {
  DocumentMongodb,
  DocumentMongodbSetup,
  MongoCollection,
  type MongoDocument,
} from './mongodb.ts';
// The MongoDB driver is not re-exported here: importing the store loads none. It comes from
// `@leyyo/document-mongodb/sdk`.

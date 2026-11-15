import './guard.ts';

export {
  DOCUMENT_MONGODB_CONFIG,
  DOCUMENT_MONGODB_DEFAULT_ACQUIRE_TIMEOUT_MS,
  DOCUMENT_MONGODB_DEFAULT_SOCKET_TIMEOUT_MS,
  DocumentMongodbConfig,
  type DocumentMongodbOptions,
} from './config/mongodb.config.ts';
export {
  DocumentMongodb,
  DocumentMongodbSetup,
  MongoCollection,
  type MongoDocument,
} from './mongodb.ts';
// The only MongoDB driver of the process; applications import it from here.
export * as mongodb from 'mongodb';

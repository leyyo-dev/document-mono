import './guard.ts';

export { MongoConfig } from './config/mongo.config.ts';
export {
  MongoCollection,
  MongoSetup,
  MongoStore,
  type MongoDocument,
  type MongoOptions,
  type MongoSetupOptions,
} from './mongodb.ts';
// The only MongoDB driver of the process; applications import it from here.
export * as mongodb from 'mongodb';

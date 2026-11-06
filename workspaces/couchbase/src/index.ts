import './guard.ts';

export { CouchbaseConfig } from './config/couchbase.config.ts';
export {
  CouchbaseCollection,
  CouchbaseSetup,
  CouchbaseStore,
  type CouchbaseOptions,
  type CouchbaseSetupOptions,
} from './couchbase.ts';
// The only Couchbase SDK of the process; applications import it from here.
export { default as couchbase } from 'couchbase';

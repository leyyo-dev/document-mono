import './guard.ts';

export {
  DOCUMENT_COUCHBASE_CONFIG,
  DocumentCouchbaseConfig,
  type DocumentCouchbaseOptions,
} from './config/couchbase.config.ts';
export {
  CouchbaseCollection,
  DocumentCouchbase,
  DocumentCouchbaseSetup,
  type DocumentCouchbaseNative,
} from './couchbase.ts';
// The only Couchbase SDK of the process; applications import it from here.
export { default as couchbase } from 'couchbase';

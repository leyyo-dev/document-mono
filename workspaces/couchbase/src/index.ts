import './guard.ts';

export {
  DOCUMENT_COUCHBASE_CONFIG,
  DOCUMENT_COUCHBASE_DEFAULT_KV_TIMEOUT_MS,
  DOCUMENT_COUCHBASE_DEFAULT_QUERY_TIMEOUT_MS,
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

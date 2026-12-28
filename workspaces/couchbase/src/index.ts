import './leyyo/guard.ts';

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
// The Couchbase SDK is not re-exported here: importing the driver loads none. It comes from
// `@leyyo/document-couchbase/sdk`.

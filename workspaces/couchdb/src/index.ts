import './leyyo/guard.ts';

export {
  DOCUMENT_COUCHDB_CONFIG,
  DOCUMENT_COUCHDB_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentCouchdbConfig,
  type DocumentCouchdbOptions,
} from './config/couchdb.config.ts';
export {
  CouchdbCollection,
  DocumentCouchdb,
  DocumentCouchdbSetup,
  type CouchdbRequest,
  type DocumentCouchdbNative,
} from './couchdb.ts';
// `nano` is not re-exported here: importing the driver loads no client. It comes from
// `@leyyo/document-couchdb/sdk`.

import './leyyo/guard.ts';

export {
  DOCUMENT_FIRESTORE_CONFIG,
  DOCUMENT_FIRESTORE_DEFAULT_PING_TIMEOUT_MS,
  DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentFirestoreConfig,
  type DocumentFirestoreOptions,
} from './config/firestore.config.ts';
export { DocumentFirestore, DocumentFirestoreSetup, FirestoreCollection } from './firestore.ts';
// The Firestore SDK is not re-exported here: importing the driver loads none. It comes from
// `@leyyo/document-firestore/sdk`.

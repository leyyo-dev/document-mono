import './guard.ts';

export {
  DOCUMENT_FIRESTORE_CONFIG,
  DOCUMENT_FIRESTORE_DEFAULT_PING_TIMEOUT_MS,
  DOCUMENT_FIRESTORE_DEFAULT_REQUEST_TIMEOUT_MS,
  DocumentFirestoreConfig,
  type DocumentFirestoreOptions,
} from './config/firestore.config.ts';
export { DocumentFirestore, DocumentFirestoreSetup, FirestoreCollection } from './firestore.ts';
// The only Firestore SDK of the process; applications import it from here.
export { default as firestore } from '@google-cloud/firestore';

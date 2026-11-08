import './guard.ts';

export {
  DOCUMENT_FIRESTORE_CONFIG,
  DocumentFirestoreConfig,
  type DocumentFirestoreOptions,
} from './config/firestore.config.ts';
export { DocumentFirestore, DocumentFirestoreSetup, FirestoreCollection } from './firestore.ts';
// The only Firestore SDK of the process; applications import it from here.
export { default as firestore } from '@google-cloud/firestore';

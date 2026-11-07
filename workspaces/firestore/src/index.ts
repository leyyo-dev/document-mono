import './guard.ts';

export { FirestoreConfig } from './config/firestore.config.ts';
export {
  FirestoreCollection,
  FirestoreSetup,
  FirestoreStore,
  type FirestoreOptions,
  type FirestoreSetupOptions,
} from './firestore.ts';
// The only Firestore SDK of the process; applications import it from here.
export { default as firestore } from '@google-cloud/firestore';

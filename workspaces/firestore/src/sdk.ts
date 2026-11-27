/**
 * The Firestore SDK the driver uses, for applications: `import { firestore } from
 * '@leyyo/document-firestore/sdk'`. Kept out of the main entry, so importing the driver loads no
 * SDK; the driver loads it when a store opens. The only Firestore SDK of the process.
 */
export { default as firestore } from '@google-cloud/firestore';

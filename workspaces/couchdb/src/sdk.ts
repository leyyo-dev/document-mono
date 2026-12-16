/**
 * The CouchDB client the driver uses, Apache's `nano`, for applications: `import { nano } from
 * '@leyyo/document-couchdb/sdk'`. Kept out of the main entry, so importing the driver loads no
 * client; the driver loads it when a store opens. The only `nano` of the process.
 */
export { default as nano } from 'nano';

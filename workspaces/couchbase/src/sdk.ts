/**
 * The Couchbase SDK the driver uses, for applications and the packages that build on the driver:
 * `import { couchbase } from '@leyyo/document-couchbase/sdk'`. Kept out of the main entry, so
 * importing the driver loads no SDK; the driver loads it when a store opens. The only Couchbase SDK
 * of the process.
 */
export { default as couchbase } from 'couchbase';

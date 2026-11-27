/**
 * The MongoDB driver the store uses, for applications and the packages that build on it:
 * `import { mongodb } from '@leyyo/document-mongodb/sdk'`. Kept out of the main entry, so importing
 * the store loads no driver; the store loads it when it opens. The only MongoDB driver of the
 * process.
 */
export * as mongodb from 'mongodb';

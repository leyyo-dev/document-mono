import { Config, Field, Sealed, Secret } from '@leyyo/core';
import type { DocumentOptions } from '@leyyo/document';

/** The FQN of `DocumentCouchbaseConfig`, its token in `.configure(...)`. */
export const DOCUMENT_COUCHBASE_CONFIG = 'leyyo.document.couchbase.DocumentCouchbaseConfig';

/** The options of a Couchbase store. */
export interface DocumentCouchbaseOptions extends DocumentOptions {
  /** The connection string: `couchbase://host` or `couchbases://host`. */
  readonly url: string;
  /** The user. */
  readonly username: string;
  /** The password of the user. */
  readonly password?: string | undefined;
  /** The bucket of the collections. */
  readonly bucket: string;
  /** The scope of the collections; `_default` when missing. */
  readonly scope?: string | undefined;
}

/**
 * The config of a Couchbase store, `DOCUMENT_COUCHBASE_*`, read only when a store uses it
 * (`.configure(DOCUMENT_COUCHBASE_CONFIG)`). The Couchbase SDK reads no environment variable of its
 * own, so there are no aliases.
 */
@Config(DOCUMENT_COUCHBASE_CONFIG, { prefix: 'DOCUMENT_COUCHBASE', onDemand: true })
export class DocumentCouchbaseConfig implements DocumentCouchbaseOptions {
  /** `DOCUMENT_COUCHBASE_URL`. */
  @Field('text') @Sealed() url!: string;
  /** `DOCUMENT_COUCHBASE_USERNAME`. */
  @Field('text') @Sealed() username!: string;
  /** `DOCUMENT_COUCHBASE_PASSWORD`. */
  @Field('text | undefined') @Secret() @Sealed() password: string | undefined;
  /** `DOCUMENT_COUCHBASE_BUCKET`. */
  @Field('text') @Sealed() bucket!: string;
  /** `DOCUMENT_COUCHBASE_SCOPE`. */
  @Field('text') @Sealed() scope = '_default';
  /** `DOCUMENT_COUCHBASE_SCAN_LIMIT`. */
  @Field('integer | undefined') scanLimit: number | undefined;
}

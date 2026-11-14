import { Config, Field, Sealed, Secret } from '@leyyo/core';
import type { DocumentOptions } from '@leyyo/document';

/** The FQN of `DocumentMongodbConfig`, its token in `.configure(...)`. */
export const DOCUMENT_MONGODB_CONFIG = 'leyyo.document.mongodb.DocumentMongodbConfig';

/** The options of a MongoDB store. */
export interface DocumentMongodbOptions extends DocumentOptions {
  /** The connection string: `mongodb://host` or `mongodb+srv://host`; it may hold credentials. */
  readonly url: string;
  /** The database of the collections. */
  readonly database: string;
  /** The user, when the URL has none and `.native({ auth })` gives none. */
  readonly username?: string | undefined;
  /** The password of the user. */
  readonly password?: string | undefined;
}

/**
 * The config of a MongoDB store, `DOCUMENT_MONGODB_*`, read only when a store uses it
 * (`.configure(DOCUMENT_MONGODB_CONFIG)`). The MongoDB driver reads no environment variable of its
 * own, so there are no aliases.
 */
@Config(DOCUMENT_MONGODB_CONFIG, { prefix: 'DOCUMENT_MONGODB', onDemand: true })
export class DocumentMongodbConfig implements DocumentMongodbOptions {
  /** `DOCUMENT_MONGODB_URL` (a secret: it may hold credentials). */
  @Field('text') @Secret() @Sealed() url!: string;
  /** `DOCUMENT_MONGODB_DATABASE`. */
  @Field('text') @Sealed() database!: string;
  /** `DOCUMENT_MONGODB_USERNAME`. */
  @Field('text | undefined') @Sealed() username: string | undefined;
  /** `DOCUMENT_MONGODB_PASSWORD`. */
  @Field('text | undefined') @Secret() @Sealed() password: string | undefined;
  /** `DOCUMENT_MONGODB_SCAN_LIMIT`. */
  @Field('integer | undefined') scanLimit: number | undefined;
}

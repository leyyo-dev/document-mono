import { Alias, Config, Field, Sealed } from '@leyyo/core';
import type { DocumentOptions } from '@leyyo/document';

/** The FQN of `DocumentFirestoreConfig`, its token in `.configure(...)`. */
export const DOCUMENT_FIRESTORE_CONFIG = 'leyyo.document.firestore.DocumentFirestoreConfig';

/**
 * The options of a Firestore store. Credentials come from Application Default Credentials or from
 * `.native({ credentials })`.
 */
export interface DocumentFirestoreOptions extends DocumentOptions {
  /** The Google Cloud project; from the credentials when missing. */
  readonly projectId?: string | undefined;
  /** The database; `(default)` when missing. */
  readonly databaseId?: string | undefined;
  /** `host:port` of the Firestore emulator, for local runs. */
  readonly emulatorHost?: string | undefined;
}

/**
 * The config of a Firestore store, `DOCUMENT_FIRESTORE_*`, read only when a store uses it
 * (`.configure(DOCUMENT_FIRESTORE_CONFIG)`). The client's own variables are aliases:
 * `GOOGLE_CLOUD_PROJECT` and `FIRESTORE_EMULATOR_HOST`.
 */
@Config(DOCUMENT_FIRESTORE_CONFIG, { prefix: 'DOCUMENT_FIRESTORE', onDemand: true })
export class DocumentFirestoreConfig implements DocumentFirestoreOptions {
  /** `DOCUMENT_FIRESTORE_PROJECT_ID`, or `GOOGLE_CLOUD_PROJECT`. */
  @Field('text | undefined') @Alias('GOOGLE_CLOUD_PROJECT') @Sealed() projectId: string | undefined;
  /** `DOCUMENT_FIRESTORE_DATABASE_ID`. */
  @Field('text | undefined') @Sealed() databaseId: string | undefined;
  /** `DOCUMENT_FIRESTORE_EMULATOR_HOST`, or `FIRESTORE_EMULATOR_HOST`. */
  @Field('text | undefined') @Alias('FIRESTORE_EMULATOR_HOST') @Sealed() emulatorHost:
    string | undefined;
  /** `DOCUMENT_FIRESTORE_SCAN_LIMIT`. */
  @Field('integer | undefined') scanLimit: number | undefined;
}

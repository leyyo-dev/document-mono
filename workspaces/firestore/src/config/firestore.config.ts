import { Config, Field } from '@leyyo/core';

/**
 * Settings of the Firestore store (`FIRESTORE_*`). Each value may also be given in code through
 * `.firestore({ ... })`; a second store reads its own section (`forkConfig`) and passes it there.
 * Credentials come from Application Default Credentials or from the settings in code.
 */
@Config('leyyo.document.firestore.FirestoreConfig', { prefix: 'FIRESTORE' })
export class FirestoreConfig {
  /** The Google Cloud project (`FIRESTORE_PROJECT_ID`); from the credentials when missing. */
  @Field('text | undefined') projectId: string | undefined;
  /** The database (`FIRESTORE_DATABASE_ID`); `(default)` when missing. */
  @Field('text | undefined') databaseId: string | undefined;
  /** `host:port` of the Firestore emulator (`FIRESTORE_EMULATOR_HOST`), for local runs. */
  @Field('text | undefined') emulatorHost: string | undefined;
}

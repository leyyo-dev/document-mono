import { Config, Field } from '@leyyo/core';

/** The FQN of `DocumentMigrateConfig`. */
export const DOCUMENT_MIGRATE_CONFIG = 'leyyo.document.migrate.DocumentMigrateConfig';

/** The FQN of `DocumentSeedConfig`. */
export const DOCUMENT_SEED_CONFIG = 'leyyo.document.migrate.DocumentSeedConfig';

/** Whether the migrations of the document stores run when the application starts, `DOCUMENT_MIGRATE_*`. */
@Config(DOCUMENT_MIGRATE_CONFIG, { prefix: 'DOCUMENT_MIGRATE' })
export class DocumentMigrateConfig {
  /**
   * `DOCUMENT_MIGRATE_ON_START` (`leyyo start --migrate`): applies the pending migrations of every
   * attached document store at bootstrap, before anything serves; a store left for its first call
   * opens for its steps (one without steps stays closed).
   */
  @Field('boolean')
  onStart = false;
}

/** Whether the seeds of the document stores run when the application starts, `DOCUMENT_SEED_*`. */
@Config(DOCUMENT_SEED_CONFIG, { prefix: 'DOCUMENT_SEED' })
export class DocumentSeedConfig {
  /**
   * `DOCUMENT_SEED_ON_START` (`leyyo start --seed`): applies the pending seeds of `DEPLOY_ENV` on
   * every attached document store at the end of bootstrap, after the migrations, once the
   * container is ready, before anything serves; a store left for its first call opens for its
   * steps.
   */
  @Field('boolean')
  onStart = false;
}

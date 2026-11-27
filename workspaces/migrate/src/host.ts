import { config, Injectable, OnBootstrap, tasks } from '@leyyo/core';
import { DOCUMENT_MAX_TIMER_MS, DocumentHost } from '@leyyo/document';
import { migrateHooks } from '@leyyo/migrate';
import { documentMigrate } from './area.ts';
import { DocumentMigrateConfig, DocumentSeedConfig } from './config.ts';

/**
 * Applies the migrations at bootstrap when `DOCUMENT_MIGRATE_ON_START` is on: after `DocumentHost`
 * registered the stores (a store left for its first call opens here when it has steps), before
 * the ready stage, where servers start to listen. A run of `leyyo run`
 * skips it; the task does its own work. Joins the application when the package is imported.
 */
@Injectable()
export class DocumentMigrateHost {
  /** Applies the pending migrations of every attached store, when asked to. */
  @OnBootstrap({ after: [DocumentHost], timeoutMs: DOCUMENT_MAX_TIMER_MS })
  async migrate(): Promise<void> {
    if (!tasks.isTask && config.get(DocumentMigrateConfig).onStart) {
      await documentMigrate.migrate();
    }
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `DOCUMENT_SEED_ON_START` is on:
 * after the migrations and every other bootstrap hook (but the seeds of the other areas), before
 * the ready stage. A run of `leyyo run` skips it. Joins the application when the package is
 * imported.
 */
@Injectable()
export class DocumentSeedHost {
  /** Applies the pending seeds of every attached store, when asked to. */
  @OnBootstrap(migrateHooks.seedHook(() => DocumentSeedHost, DOCUMENT_MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (!tasks.isTask && config.get(DocumentSeedConfig).onStart) {
      await documentMigrate.seed();
    }
  }
}

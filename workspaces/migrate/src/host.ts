import { Injectable, OnBootstrap, OnVerify, tasks } from '@leyyo/core';
import { DOCUMENT_MAX_TIMER_MS, DocumentHost } from '@leyyo/document';
import { migrateHooks } from '@leyyo/migrate';
import { documentStartRuns } from './start-runs.ts';

/**
 * Applies the migrations at bootstrap when `DOCUMENT_MIGRATE_ON_START` is on: after `DocumentHost`
 * registered the stores (a store left for its first call opens here when it has steps), before
 * the ready stage, where servers start to listen. With it off, it checks them instead
 * (`DOCUMENT_MIGRATE_SHOULD_CHECK`, on by default): a step the history has and the code does not
 * is a warning, so a pod of an older image says its schema is ahead of it. A store attached after
 * it ran gets the same during the start: one attached inside a later bootstrap hook before the
 * seeds, at the end of bootstrap; one attached inside a ready hook at `verify`, before the
 * application counts as running. One attached while the application runs gets none: the
 * application calls `documentMigrate.migrate(['--<tech>', name])` itself, and a developer warning
 * says so once per store (`leyyo.document.migrate.late-source`). A run of `leyyo run` skips all of
 * it; the task does its own work. Joins the application when the package is imported.
 */
@Injectable()
export class DocumentMigrateHost {
  /**
   * Applies the pending migrations of every attached store, when asked to; checks them against
   * the history otherwise.
   */
  @OnBootstrap({ after: [DocumentHost], timeoutMs: DOCUMENT_MAX_TIMER_MS })
  async migrate(): Promise<void> {
    documentStartRuns.reset();
    if (tasks.isTask) {
      return;
    }
    documentStartRuns.watchLate();
    await documentStartRuns.migrate();
  }

  /**
   * Applies the pending migrations of the stores attached inside a ready hook (or checks them),
   * after every ready hook; a failing one stops the start, as at bootstrap.
   * @throws {BaseError} the errors of `migrate`.
   */
  @OnVerify({ after: [DocumentHost], timeoutMs: DOCUMENT_MAX_TIMER_MS })
  async migrateLate(): Promise<void> {
    await documentStartRuns.migrate();
  }
}

/**
 * Applies the seeds of `DEPLOY_ENV` at the end of bootstrap when `DOCUMENT_SEED_ON_START` is on:
 * after the migrations and every other bootstrap hook (but the seeds of the other areas), before
 * the ready stage. A store attached inside a bootstrap hook after `DocumentMigrateHost` ran is
 * migrated here first (whether the seeds are on or not), one attached inside a ready hook is
 * migrated and seeded at `verify`. A run of `leyyo run` skips it. Joins the application when the
 * package is imported.
 */
@Injectable()
export class DocumentSeedHost {
  /**
   * Applies the pending migrations of the stores attached since `DocumentMigrateHost` ran, then
   * the pending seeds of every attached store, when asked to.
   */
  @OnBootstrap(migrateHooks.seedHook(() => DocumentSeedHost, DOCUMENT_MAX_TIMER_MS))
  async seed(): Promise<void> {
    if (!tasks.isTask) {
      await documentStartRuns.seed();
    }
  }

  /**
   * Applies the pending seeds of the stores attached inside a ready hook, after their
   * migrations; a failing one stops the start.
   * @throws {BaseError} the errors of `seed`.
   */
  @OnVerify({ after: [DocumentMigrateHost], timeoutMs: DOCUMENT_MAX_TIMER_MS })
  async seedLate(): Promise<void> {
    await documentStartRuns.seed();
    // The last pass: a store attached from here on is warned of, never migrated.
    documentStartRuns.finish();
  }
}

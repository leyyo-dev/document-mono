import { config, testResets } from '@leyyo/core';
import { migrateRunner } from '@leyyo/migrate';
import { documents, type DocumentBase } from '@leyyo/document';
import { documentArea } from './area.ts';
import { DocumentMigrateConfig, DocumentSeedConfig } from './config.ts';

/**
 * The steps that run at start (`DOCUMENT_MIGRATE_ON_START`, `DOCUMENT_SEED_ON_START`), and which attached
 * stores had theirs: a store attached after a pass (inside a bootstrap hook that runs
 * after `DocumentMigrateHost`, or a ready hook) gets them in the next one, its migrations always before
 * its seeds (record-39). Internal to `@leyyo/document-migrate`.
 */
export interface DocumentStartRuns {
  /** Forgets which stores had their steps; a start begins with it. */
  reset(): void;
  /**
   * Applies the pending migrations of the attached stores that had no pass yet, when
   * `DOCUMENT_MIGRATE_ON_START` is on; checks them against the history otherwise
   * (`DOCUMENT_MIGRATE_SHOULD_CHECK`).
   * @throws {BaseError} the errors of `documentMigrate.migrate()` and `documentMigrate.check()`.
   */
  migrate(): Promise<void>;
  /**
   * Applies the pending seeds of the attached stores that had no pass yet, when
   * `DOCUMENT_SEED_ON_START` is on; their migrations first.
   * @throws {BaseError} the errors of `documentMigrate.migrate()` and `documentMigrate.seed()`.
   */
  seed(): Promise<void>;
}

class DocumentStartRunsImpl implements DocumentStartRuns {
  /** The stores whose migrations ran, or were checked, in this start. */
  private readonly _migrated = new Set<DocumentBase>();
  /** The stores whose seeds ran in this start. */
  private readonly _seeded = new Set<DocumentBase>();

  reset(): void {
    this._migrated.clear();
    this._seeded.clear();
  }

  async migrate(): Promise<void> {
    const list = documents.list().filter((d) => !this._migrated.has(d));
    if (list.length === 0) {
      return;
    }
    const options = config.get(DocumentMigrateConfig);
    const area = { ...documentArea, connections: () => list };
    if (options.onStart) {
      await migrateRunner.run(area, 'migration');
    } else if (options.shouldCheck) {
      await migrateRunner.check(area, 'migration');
    }
    list.forEach((d) => this._migrated.add(d));
  }

  async seed(): Promise<void> {
    // A store attached since the migrations ran is migrated before it is seeded.
    await this.migrate();
    if (!config.get(DocumentSeedConfig).onStart) {
      return;
    }
    const list = documents.list().filter((d) => !this._seeded.has(d));
    if (list.length === 0) {
      return;
    }
    await migrateRunner.run({ ...documentArea, connections: () => list }, 'seed');
    list.forEach((d) => this._seeded.add(d));
  }
}

/** The steps of the start, store by store. */
export const documentStartRuns: DocumentStartRuns = new DocumentStartRunsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.document-migrate.documentStartRuns', () => {
  documentStartRuns.reset();
});

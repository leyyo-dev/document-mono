import { config, developerWarnings, logger, testResets } from '@leyyo/core';
import { migrateRunner } from '@leyyo/migrate';
import { documents, type DocumentBase } from '@leyyo/document';
import { documentArea } from './area.ts';
import { DocumentMigrateConfig, DocumentSeedConfig } from './config.ts';

const log = logger.named('leyyo.document-migrate.DocumentStartRuns');

/**
 * The steps that run at start (`DOCUMENT_MIGRATE_ON_START`, `DOCUMENT_SEED_ON_START`), and which attached
 * stores had theirs: a store attached after a pass (inside a bootstrap hook that runs
 * after `DocumentMigrateHost`, or a ready hook) gets them in the next one, its migrations always before
 * its seeds (record-39). Internal to `@leyyo/document-migrate`.
 */
export interface DocumentStartRuns {
  /** Forgets which stores had their steps, and that a start ended; a start begins with it. */
  reset(): void;
  /**
   * Asks the pool to tell of every store attached from now on (`observe` of its watch): one
   * attached once the start ended (`finish`) gets no steps, and is warned of once
   * (`leyyo.document.migrate.late.source`). `DocumentHost` ends it as it stops.
   */
  watchLate(): void;
  /** The last pass of the start ran: a store attached from now on gets no steps. */
  finish(): void;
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

  /** Whether the last pass of the start ran: nothing runs by itself from then on. */
  private _isFinished = false;

  reset(): void {
    this._migrated.clear();
    this._seeded.clear();
    this._isFinished = false;
  }

  watchLate(): void {
    documents.$leyyo.watch.observe(this._warnLate, (e) => {
      log.error('The warning of a document store attached after the start failed', e);
    });
  }

  finish(): void {
    this._isFinished = true;
  }

  /**
   * Says once per store that one attached while the application runs got none of the steps the
   * start gives; nothing is run and nothing is opened for it. A field, so the same function
   * observes once however often the host starts.
   */
  private readonly _warnLate = (store: DocumentBase): void => {
    if (!this._isFinished) {
      // Attached during the start: the next pass takes it.
      return;
    }
    const skipped = [
      ...(config.get(DocumentMigrateConfig).onStart ? ['migrations'] : []),
      ...(config.get(DocumentSeedConfig).onStart ? ['seeds'] : []),
    ];
    if (skipped.length === 0) {
      // Nothing runs at start either (the check of the history alone is not worth a warning).
      return;
    }
    developerWarnings.warn(
      'leyyo.document.migrate.late.source',
      `The document store ${store.name} (${store.tech}) was attached after the start: its ${skipped.join(' and ')} did not run`,
      {
        store: store.name,
        driver: store.tech,
        skipped,
        hint: 'The steps of the start (DOCUMENT_MIGRATE_ON_START, DOCUMENT_SEED_ON_START) run for the stores attached before the start ended; one attached while the application runs gets none, and nothing counted its pending steps: that needs its history, so an open store.',
        fix: `Call await documentMigrate.migrate(['--${store.tech}', '${store.name}']) (and documentMigrate.seed with the same arguments) after the attach, or attach the store in a bootstrap or ready hook, where the start runs them.`,
      },
    );
  };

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

import { documents, type DocumentBase } from '@leyyo/document';
import {
  createStepBooks,
  migrateRunner,
  type MigrateArea,
  type MigrateCheck,
  type MigrateReport,
} from '@leyyo/migrate';
import { DocumentMigrateTarget } from './migrate-target.ts';

const books = createStepBooks<DocumentBase>('document');

/**
 * The migrations of the document stores, written in code:
 * `documentMigrations.define({ connection, version, name, up })`. A step gets the store and
 * makes collections, indexes and the data that must be complete (a backfill).
 */
export const documentMigrations = books.migrations;

/**
 * The seeds of the document stores, written in code:
 * `documentSeeds.define({ connection, environments, version, name, run })`.
 */
export const documentSeeds = books.seeds;

/**
 * The document area of `@leyyo/migrate`: the attached stores of `@leyyo/document` and their steps
 * in code (no files: a step of a document store is TypeScript), under the lock of
 * `migrateLock` per store.
 */
export const documentArea: MigrateArea<DocumentBase, DocumentBase> = {
  area: 'document',
  migrations: documentMigrations,
  seeds: documentSeeds,
  /** The attached connections of the area. */
  connections: () => documents.list(),
  /** The target of a connection: its lock, its history and how a step runs. */
  target: (store) => new DocumentMigrateTarget(store),
};

/** Runs the migrations and the seeds of the attached document stores. */
export interface DocumentMigrate {
  /**
   * Applies the pending migrations: of the stores `args` names (`--<tech> [name]`, repeated; the
   * name `main` when it is left out), or of every attached store that has migrations. The stores
   * run one after another; each holds its lock while it runs.
   * @throws {DeveloperError} the developer errors of `migrateRunner.run` of `@leyyo/migrate`.
   * @throws {MigrateLockTimeoutError} when another process held a store's lock too long.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  migrate(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Applies the pending seeds of `DEPLOY_ENV`, selected as `migrate` selects.
   * @throws {DeveloperError} the developer errors of `migrate`.
   * @throws {BaseError} the error of a failing step; the steps before it stay applied.
   */
  seed(args?: readonly string[]): Promise<readonly MigrateReport[]>;
  /**
   * Checks the migrations of every attached store that has some against its history, without the
   * lock: a step the history has and the code does not is logged as a warning (`The history has
   * steps the code does not`). `DocumentMigrateHost` runs it at bootstrap where the migrations do
   * not run. A history that cannot be read is logged at `debug` and skipped.
   * @throws {DeveloperError} the developer errors of the steps (`leyyo.migrate.duplicate-version`).
   */
  check(): Promise<readonly MigrateCheck[]>;
}

class DocumentMigrateImpl implements DocumentMigrate {
  migrate(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(documentArea, 'migration', args);
  }

  seed(args: readonly string[] = []): Promise<readonly MigrateReport[]> {
    return migrateRunner.run(documentArea, 'seed', args);
  }

  check(): Promise<readonly MigrateCheck[]> {
    return migrateRunner.check(documentArea, 'migration');
  }
}

/** The migrations and the seeds of the attached document stores. */
export const documentMigrate: DocumentMigrate = new DocumentMigrateImpl();

// `leyyo run document.migrate` and `leyyo run document.seed` (`leyyo migrate document`).
migrateRunner.defineTasks(documentArea);

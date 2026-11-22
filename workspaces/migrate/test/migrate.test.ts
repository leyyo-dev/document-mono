import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, tasks } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, type DocumentBase } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import {
  DOCUMENT_MIGRATE_COLLECTION,
  documentMigrate,
  documentMigrations,
  documentSeeds,
  DocumentMigrateTarget,
} from '@leyyo/document-migrate';
import { MigrateLockTimeoutError, migrateEngine } from '@leyyo/migrate';

/** An open memory store of Velo's catalog. */
async function store(name?: string): Promise<DocumentBase> {
  const db = DocumentMemory.create(name).configure({}).attach();
  await db.connect();
  return db;
}

/** A migration that makes the bikes collection and an index, and notes that it ran. */
function bikesMigration(ran: string[], version = 1): void {
  documentMigrations.define({
    connection: 'main',
    version,
    name: `bikes-${String(version)}`,
    up: async (db) => {
      ran.push(String(version));
      const bikes = db.collection('bikes');
      await bikes.ensureCollection();
      await bikes.ensureIndex({ name: 'ix_bikes_category', fields: ['category'] });
    },
  });
}

beforeEach(() => {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(documents.list().map((d) => d.close()));
  documents.$testReset();
  documentMigrations.$testReset();
  documentSeeds.$testReset();
  config.$testReset();
});

describe('migrations of a document store', () => {
  test('[document-t171] steps in code run once, by version, recorded in leyyo_migrations', async () => {
    const db = await store();
    const ran: string[] = [];
    bikesMigration(ran, 2);
    bikesMigration(ran, 1);
    const [report] = await documentMigrate.migrate();
    assert.equal(report?.area, 'document');
    assert.equal(report.tech, 'memory');
    testMatch.same(ran, ['1', '2']);
    const again = await documentMigrate.migrate();
    testMatch.same(again[0]?.applied, []);
    testMatch.same(ran, ['1', '2']);
    const history = await db.collection(DOCUMENT_MIGRATE_COLLECTION).find({ isConsistent: true });
    testMatch.same(history.map((h) => h.key).sort(), ['migration:1', 'migration:2']);
    testMatch.like(history.find((h) => h.key === 'migration:1')?.value, {
      kind: 'migration',
      version: 1,
      name: 'bikes-1',
      checksum: null,
    });
    // The lease is given up after the run.
    assert.equal(await db.collection(DOCUMENT_MIGRATE_COLLECTION).get('lease'), undefined);
  });

  test('[document-t172] two processes at once: one applies the steps, the other waits and finds them applied', async () => {
    vi.useFakeTimers();
    const db = await store();
    const ran: string[] = [];
    documentMigrations.define({
      connection: 'main',
      version: 1,
      name: 'slow',
      up: async () => {
        ran.push('1');
        await new Promise<void>((resolve) => setTimeout(resolve, 1500));
      },
    });
    const steps = migrateEngine.merge(db, 'migration', documentMigrations.list('main'));
    const first = migrateEngine.run(new DocumentMigrateTarget(db), 'migration', steps);
    const second = migrateEngine.run(new DocumentMigrateTarget(db), 'migration', steps);
    await vi.advanceTimersByTimeAsync(5000);
    const reports = await Promise.all([first, second]);
    testMatch.same(ran, ['1']);
    testMatch.same(
      reports.map((r) => r.applied.length),
      [1, 0],
    );
  });

  test('[document-t173] the lease of a process that died is taken once its time is up; a long wait fails', async () => {
    vi.useFakeTimers();
    const db = await store();
    const lock = db.collection(DOCUMENT_MIGRATE_COLLECTION);
    await lock.ensureCollection();
    await lock.insert('lease', { owner: 'dead-pod', until: Date.now() + 90_000 });
    const ran: string[] = [];
    bikesMigration(ran);
    const run = documentMigrate.migrate();
    await vi.advanceTimersByTimeAsync(91_000);
    await run;
    testMatch.same(ran, ['1']);
    await lock.insert('lease', { owner: 'busy-pod', until: Date.now() + 600_000 });
    bikesMigration(ran, 2);
    const waiting = testTool.rejectionOf(documentMigrate.migrate());
    await vi.advanceTimersByTimeAsync(301_000);
    assert.ok((await waiting) instanceof MigrateLockTimeoutError);
  });

  test('[document-t174] seeds of DEPLOY_ENV, stores picked by type and name, and the tasks of the area', async () => {
    const main = await store();
    await store('reports');
    const seeded: string[] = [];
    documentSeeds.define({
      connection: 'reports',
      environments: ['test', 'development'],
      version: 1,
      name: 'demo-bikes',
      run: async (db) => {
        seeded.push(db.name);
        await db.collection('bikes').upsert('bike-1', { name: 'Velo Urban 3' });
      },
    });
    documentSeeds.define({
      connection: 'reports',
      environments: ['production'],
      version: 2,
      name: 'live-only',
      run: () => {
        seeded.push('production');
        return Promise.resolve();
      },
    });
    const reports = await documentMigrate.seed(['--memory', 'reports']);
    testMatch.same(seeded, ['reports']);
    assert.equal(reports.length, 1);
    assert.equal(await main.collection(DOCUMENT_MIGRATE_COLLECTION).get('seed:1'), undefined);
    assert.ok(tasks.find('document.migrate') !== undefined);
    assert.ok(tasks.find('document.seed') !== undefined);
  });
});

import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  config,
  connections,
  developerWarnings,
  type DeveloperWarning,
  Injectable,
  Logger,
  OnBootstrap,
  OnReady,
  tasks,
  type DeveloperError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DocumentHost,
  documents,
  type DocumentBase,
  DocumentUnavailableError,
  type DocumentSettings,
} from '@leyyo/document';
import {
  DocumentMemory,
  DocumentMemorySetup,
  type DocumentMemoryOptions,
} from '@leyyo/document/testing';
import {
  DOCUMENT_MIGRATE_COLLECTION,
  documentMigrate,
  documentMigrations,
  documentSeeds,
  DocumentMigrateHost,
  DocumentMigrateTarget,
  DocumentSeedHost,
} from '@leyyo/document-migrate';
import { locks } from '@leyyo/lock';
import { fakeLockClock } from '@leyyo/lock-testing';
import { migrateEngine } from '@leyyo/migrate';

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
  locks.attachMemory();
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(documents.list().map((d) => d.close()));
  documents.$testReset();
  documentMigrations.$testReset();
  documentSeeds.$testReset();
  config.$testReset();
  locks.$testReset();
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
    // The lock is freed after the run.
    assert.notEqual(await locks.tryAcquire('migrate:memory/main'), undefined);
  });

  test('[document-t172] two processes at once: one applies the steps, the other waits and finds them applied', async () => {
    const db = await store();
    const ran: string[] = [];
    documentMigrations.define({
      connection: 'main',
      version: 1,
      name: 'slow',
      up: async () => {
        ran.push('1');
        await sleep(300);
      },
    });
    const steps = migrateEngine.merge(db, 'migration', documentMigrations.list('main'));
    const first = migrateEngine.run(new DocumentMigrateTarget(db), 'migration', steps);
    const second = migrateEngine.run(new DocumentMigrateTarget(db), 'migration', steps);
    const reports = await Promise.all([first, second]);
    testMatch.same(ran, ['1']);
    testMatch.same(
      reports.map((r) => r.applied.length),
      [1, 0],
    );
  });

  test('[document-t230] the run holds migrate:<tech>/<name> of the lock store: it waits for another pod, and takes the lock of a dead one once its lease ends', async () => {
    locks.$testReset();
    const clock = fakeLockClock(1_000_000);
    locks.attachMemory('main', { clock });
    await store();
    // A pod that died while it held the lock: its lease is never renewed.
    assert.notEqual(await locks.tryAcquire('migrate:memory/main', { leaseMs: 90_000 }), undefined);
    const ran: string[] = [];
    bikesMigration(ran);
    const run = documentMigrate.migrate();
    await sleep(100);
    testMatch.same(ran, []);
    clock.advance(90_001);
    await run;
    testMatch.same(ran, ['1']);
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

/** A memory store that cannot open while its name is in `FlakyMemory.down`: a server that is down. */
class FlakyMemory extends DocumentMemory {
  static readonly down = new Set<string>();

  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new FlakyMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  protected override open(): ReturnType<DocumentMemory['open']> {
    return FlakyMemory.down.has(this.name)
      ? Promise.reject(
          new DocumentUnavailableError({ connection: this.name, driver: this.tech, op: 'connect' }),
        )
      : super.open();
  }
}

describe('at start', () => {
  test('[document-t274] without DOCUMENT_MIGRATE_ON_START the host reads the history without the lock and warns of steps the code lacks', async () => {
    const db = await store();
    const ran: string[] = [];
    bikesMigration(ran);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      // No history yet: nothing to warn about, nothing applied, no lock taken.
      await new DocumentMigrateHost().migrate();
      testMatch.same(ran, []);
      testMatch.same(await new DocumentMigrateTarget(db).applied(), []);
      assert.equal(warn.mock.calls.length, 0);
      bikesMigration(ran, 2);
      await documentMigrate.migrate();
      // A pod of an older image knows step 1 only.
      documentMigrations.$testReset();
      bikesMigration(ran);
      await locks.tryAcquire('migrate:memory/main', { leaseMs: 90_000 });
      await new DocumentMigrateHost().migrate();
      assert.equal(warn.mock.calls[0]?.[0], 'The history has steps the code does not');
      testMatch.like(warn.mock.calls[0][1], {
        area: 'document',
        tech: 'memory',
        connection: 'main',
        versions: [2],
        latest: 1,
      });
      testMatch.same(
        (await documentMigrate.check()).map((c) => [c.connection, c.unknown.map((r) => r.name)]),
        [['main', ['bikes-2']]],
      );
      // Turned off, nothing is read.
      config.$testReset();
      config.load({
        sources: [
          testTool.source({ DEPLOY_ENV: 'test', DOCUMENT_MIGRATE_SHOULD_CHECK: 'false' }, 'env'),
        ],
      });
      warn.mockClear();
      await new DocumentMigrateHost().migrate();
      assert.equal(warn.mock.calls.length, 0);
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('[document-t210] with DOCUMENT_MIGRATE_ON_START and DOCUMENT_SEED_ON_START a store left for its first call opens at start when it has steps; one without stays idle', async () => {
    // Memory stores open at start by default; these wait for their first call.
    const main = DocumentMemory.create().configure({ eager: false }).attach();
    const other = DocumentMemory.create('other').configure({ eager: false }).attach();
    const ran: string[] = [];
    bikesMigration(ran);
    documentSeeds.define({
      connection: 'main',
      environments: ['test'],
      version: 1,
      name: 'demo-bikes',
      run: async (db) => {
        await db.collection('bikes').upsert('bike-1', { name: 'Velo Urban 3' });
      },
    });
    config.$testReset();
    config.load({
      sources: [
        testTool.source(
          { DEPLOY_ENV: 'test', DOCUMENT_MIGRATE_ON_START: 'true', DOCUMENT_SEED_ON_START: 'true' },
          'env',
        ),
      ],
    });
    const lifecycle = testTool.lifecycle([DocumentSeedHost, DocumentMigrateHost, DocumentHost]);
    await lifecycle.start();
    try {
      testMatch.same(ran, ['1']);
      assert.equal(main.isConnected, true);
      // Opened through `connections`, so its state and health check are its own.
      assert.equal(connections.find('document', 'main')?.isIdle, false);
      assert.equal(other.isConnected, false);
      assert.equal(connections.find('document', 'other')?.isIdle, true);
      testMatch.same((await main.collection('bikes').get('bike-1'))?.value, {
        name: 'Velo Urban 3',
      });
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
  });

  test('[document-t318] a store attached after the migrate host ran gets its steps in the same start: in a bootstrap hook before the ready stage, in a ready hook at verify, migrations before seeds; a failing one stops the start; at runtime the application runs them', async () => {
    const order: string[] = [];
    const seen: { atReady?: string[] } = {};
    const steps = { isFailing: false };
    @Injectable()
    class LateSetup {
      /** Attaches a store after the migrations of the others ran. */
      @OnBootstrap({ after: [DocumentMigrateHost] })
      attach(): void {
        DocumentMemory.create('boot').configure({}).attach();
      }

      /** Notes what the bootstrap stage left, and attaches another one. */
      @OnReady()
      use(): void {
        seen.atReady = [...order];
        DocumentMemory.create('ready').configure({}).attach();
      }
    }
    for (const name of ['main', 'boot', 'ready', 'runtime']) {
      documentMigrations.define({
        connection: name,
        version: 1,
        name: `bikes-${name}`,
        up: async (db) => {
          if (steps.isFailing && name === 'ready') {
            await db.collection('').ensureCollection();
          }
          order.push(`migrate:${name}`);
          await db.collection('bikes').ensureCollection();
        },
      });
      documentSeeds.define({
        connection: name,
        environments: ['test'],
        version: 1,
        name: `demo-${name}`,
        run: async (db) => {
          order.push(`seed:${name}`);
          await db.collection('bikes').upsert('bike-1', { name });
        },
      });
    }
    DocumentMemory.create().configure({}).attach();
    config.$testReset();
    config.load({
      sources: [
        testTool.source(
          { DEPLOY_ENV: 'test', DOCUMENT_MIGRATE_ON_START: 'true', DOCUMENT_SEED_ON_START: 'true' },
          'env',
        ),
      ],
    });
    const hosts = [DocumentSeedHost, LateSetup, DocumentMigrateHost, DocumentHost];
    const lifecycle = testTool.lifecycle(hosts);
    await lifecycle.start();
    try {
      // Migrated and seeded before the first ready hook, the migration first.
      testMatch.same(seen.atReady, ['migrate:main', 'migrate:boot', 'seed:main', 'seed:boot']);
      // Attached in a ready hook: done once the start is over; nothing ran twice.
      testMatch.same(order.slice(4), ['migrate:ready', 'seed:ready']);
      testMatch.same((await documents.get('ready').collection('bikes').get('bike-1'))?.value, {
        name: 'ready',
      });
      // While the application runs nothing runs by itself; the application asks for it.
      DocumentMemory.create('runtime').configure({}).attach();
      await testTool.flush();
      assert.equal(order.length, 6);
      await documentMigrate.migrate(['--memory', 'runtime']);
      assert.equal(order.at(-1), 'migrate:runtime');
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
    // A late migration that fails stops the start, as one at bootstrap does.
    documents.$testReset();
    DocumentMemory.create().configure({}).attach();
    steps.isFailing = true;
    const failing = testTool.lifecycle(hosts);
    try {
      assert.equal(
        await testTool.rejectionCodeOf(() => failing.start()),
        'leyyo.document.invalid-collection',
      );
      assert.equal(order.at(-1), 'seed:boot');
      assert.equal(failing.state, 'failed');
    } finally {
      connections.$testReset();
    }
  });
  // The id comes from the sql block reserved for the tests of record-39's warning in every
  // repository (sql-t457 … sql-t462), as the flow ids of a saga test: not an id of this repo.
  test('[sql-t461] a store attached while the application runs is warned of once, with what did not run and how to run it; one attached during the start, or with nothing to run at start, is not', async () => {
    @Injectable()
    class ReadySetup {
      /** Attaches one in the last stage the start still serves. */
      @OnReady()
      attach(): void {
        DocumentMemory.create('ready').configure({}).attach();
      }
    }
    const onStart = (value: string): void => {
      config.$testReset();
      config.load({
        sources: [
          testTool.source(
            { DEPLOY_ENV: 'test', DOCUMENT_MIGRATE_ON_START: value, DOCUMENT_SEED_ON_START: value },
            'env',
          ),
        ],
      });
    };
    DocumentMemory.create().configure({}).attach();
    onStart('true');
    developerWarnings.$testReset();
    const warn = vi.spyOn(developerWarnings, 'warn');
    const lifecycle = testTool.lifecycle([
      DocumentSeedHost,
      ReadySetup,
      DocumentMigrateHost,
      DocumentHost,
    ]);
    await lifecycle.start();
    try {
      assert.equal(warn.mock.calls.length, 0);
      const runtime = DocumentMemory.create('runtime').configure({ eager: false }).attach();
      DocumentMemory.create('reports').configure({ eager: false }).attach();
      const late = warn.mock.calls.filter((c) => c[0] === 'leyyo.document.migrate.late.source');
      assert.deepEqual(
        late.map((c) => c[2]?.['connection']),
        ['runtime', 'reports'],
      );
      testMatch.like(late[0]?.[2], {
        connection: 'runtime',
        driver: 'memory',
        skipped: ['migrations', 'seeds'],
      });
      assert.match(
        String(late[0]?.[2]?.['fix']),
        /documentMigrate\.migrate\(\['--memory', 'runtime'\]\)/,
      );
      // Nothing ran and nothing was opened for it.
      assert.equal(runtime.isConnected, false);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
    // Stopped: the host of the pool ended the watch, the observer with it.
    DocumentMemory.create('after-stop').configure({}).attach();
    assert.equal(warn.mock.calls.length, 2);
    // Without steps at start nothing is skipped, so nothing is said.
    documents.$testReset();
    DocumentMemory.create().configure({}).attach();
    onStart('false');
    const quiet = testTool.lifecycle([DocumentSeedHost, DocumentMigrateHost, DocumentHost]);
    await quiet.start();
    try {
      DocumentMemory.create('runtime').configure({}).attach();
      assert.equal(warn.mock.calls.length, 2);
    } finally {
      await quiet.stop();
      connections.$testReset();
      developerWarnings.$testReset();
    }
  });

  test('[document-t342] the warning about a store attached while the application runs is logged with its key, and the application goes on with the store', async () => {
    config.$testReset();
    config.load({
      sources: [testTool.source({ DEPLOY_ENV: 'test', DOCUMENT_MIGRATE_ON_START: 'true' }, 'env')],
    });
    DocumentMemory.create().configure({}).attach();
    developerWarnings.$testReset();
    const errors = vi.fn();
    vi.spyOn(
      Logger.prototype as unknown as Record<'error', unknown>,
      'error',
      'get',
    ).mockReturnValue(errors);
    const lines = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      lines,
    );
    const lifecycle = testTool.lifecycle([DocumentSeedHost, DocumentMigrateHost, DocumentHost]);
    await lifecycle.start();
    try {
      const runtime = DocumentMemory.create('runtime').configure({}).attach();
      const logged = lines.mock.calls
        .filter(([message]) => message === 'developer warning')
        .map(([, warning]) => warning as DeveloperWarning);
      assert.deepEqual(
        logged.map((w) => w.key),
        ['leyyo.document.migrate.late.source'],
      );
      assert.equal(logged[0]?.params['connection'], 'runtime');
      assert.deepEqual(errors.mock.calls, []);
      await runtime.connect();
      await runtime.collection('bikes').insert('b1', { name: 'Velo' });
      assert.equal(lifecycle.state, 'running');
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      developerWarnings.$testReset();
      vi.restoreAllMocks();
    }
  });

  /** Defines a migration and a seed that note `<store> migrated` and `<store> seeded`. */
  function lateSteps(connection: string, ran: string[]): void {
    documentMigrations.define({
      connection,
      version: 1,
      name: 'first',
      up: () => {
        ran.push(`${connection} migrated`);
        return Promise.resolve();
      },
    });
    documentSeeds.define({
      connection,
      environments: ['test'],
      version: 1,
      name: 'first',
      run: () => {
        ran.push(`${connection} seeded`);
        return Promise.resolve();
      },
    });
  }

  /** The settings of a start that runs the migrations and the seeds. */
  function loadOnStart(): void {
    config.$testReset();
    config.load({
      sources: [
        testTool.source(
          { DEPLOY_ENV: 'test', DOCUMENT_MIGRATE_ON_START: 'true', DOCUMENT_SEED_ON_START: 'true' },
          'env',
        ),
      ],
    });
  }

  test('[document-t347] an optional document store that is down at start stops nothing: the others are migrated and seeded, its own steps run when it is back, migrations before seeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const ran: string[] = [];
    loadOnStart();
    lateSteps('main', ran);
    lateSteps('reports', ran);
    FlakyMemory.down.add('reports');
    FlakyMemory.create('reports').configure({}).optional().attach();
    DocumentMemory.create().configure({}).attach();
    const lifecycle = testTool.lifecycle([DocumentSeedHost, DocumentMigrateHost, DocumentHost]);
    await lifecycle.start();
    try {
      testMatch.same(ran, ['main migrated', 'main seeded']);
      const reports = connections.find('document', 'reports');
      assert.equal(reports?.isUp, false);
      FlakyMemory.down.clear();
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(reports.isUp, true);
      testMatch.same(ran.slice(2), ['reports migrated', 'reports seeded']);
      // Done once: a later return runs nothing again.
      reports.report(new DocumentUnavailableError({ connection: 'reports', op: 'test' }));
      reports.report();
      await vi.advanceTimersByTimeAsync(1000);
      assert.equal(ran.length, 4);
    } finally {
      FlakyMemory.down.clear();
      vi.useRealTimers();
      await lifecycle.stop();
      connections.$testReset();
    }
  });

  test('[document-t349] a missing lock store stops the start also while an optional source with steps is down: a mistake of the setup is not found only when it is back', async () => {
    const ran: string[] = [];
    loadOnStart();
    locks.$testReset();
    lateSteps('reports', ran);
    FlakyMemory.down.add('reports');
    FlakyMemory.create('reports').configure({}).optional().attach();
    const lifecycle = testTool.lifecycle([DocumentSeedHost, DocumentMigrateHost, DocumentHost]);
    try {
      const error = (await testTool.rejectionOf(lifecycle.start())) as DeveloperError;
      assert.equal(error.code, 'leyyo.migrate.no-lock-store');
      testMatch.same(ran, []);
    } finally {
      FlakyMemory.down.clear();
      connections.$testReset();
    }
  });

  test('[document-t348] a required document store that is down for its steps stops the start, also next to an optional one that is down', async () => {
    const ran: string[] = [];
    loadOnStart();
    lateSteps('main', ran);
    lateSteps('reports', ran);
    ['main', 'reports'].forEach((name) => FlakyMemory.down.add(name));
    FlakyMemory.create('reports').configure({ eager: false }).optional().attach();
    FlakyMemory.create().configure({ eager: false }).attach();
    const lifecycle = testTool.lifecycle([DocumentSeedHost, DocumentMigrateHost, DocumentHost]);
    try {
      const error = (await testTool.rejectionOf(lifecycle.start())) as DeveloperError;
      testMatch.like(error.params, { target: 'DocumentMigrateHost', member: 'migrate' });
      const [cause] = error.$causes;
      assert.ok(cause instanceof DocumentUnavailableError);
      assert.equal(cause.params['connection'], 'main');
      assert.equal(lifecycle.state, 'failed');
      testMatch.same(ran, []);
    } finally {
      FlakyMemory.down.clear();
      connections.$testReset();
    }
  });
});

<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
       ░██                                                                   ░██
       ░██                                                                   ░██
 ░████████ ░███████  ░███████ ░██    ░██░█████████████  ░███████ ░████████░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██   ░██   ░██░██    ░██░██    ░██  ░██
░██    ░██░██    ░██░██       ░██    ░██░██   ░██   ░██░█████████░██    ░██  ░██
░██   ░███░██    ░██░██    ░██░██   ░███░██   ░██   ░██░██       ░██    ░██  ░██
 ░█████░██ ░███████  ░███████  ░█████░██░██   ░██   ░██ ░███████ ░██    ░██   ░████

               ░██                            ░██
                                              ░██
░█████████████ ░██ ░████████░██░████░██████░████████░███████
░██   ░██   ░██░██░██    ░██░███         ░██  ░██  ░██    ░██
░██   ░██   ░██░██░██    ░██░██     ░███████  ░██  ░█████████
░██   ░██   ░██░██░██   ░███░██    ░██   ░██  ░██  ░██
░██   ░██   ░██░██ ░█████░██░██     ░█████░██  ░████░███████
                         ░██
                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 database
🟩 migration
🟩 seed
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/document-migrate

Versioned schema changes (migrations) and starting data (seeds) of the document stores of
`@leyyo/document` (MongoDB, Couchbase, Firestore, DynamoDB, Cosmos DB), on the shared engine of
`@leyyo/migrate`: forward only, each step once, recorded in a history collection of the store.

## Steps

A step of a document store is TypeScript: it gets the store and makes collections, indexes and
the data that must be complete before the code runs on it (a backfill).

```ts
import { documentMigrations, documentSeeds } from '@leyyo/document-migrate';

documentMigrations.define({
  connection: 'main',
  version: 1,
  name: 'bikes-by-category',
  up: async (db) => {
    const bikes = db.collection('bikes');
    await bikes.ensureCollection();
    await bikes.ensureIndex({ name: 'ix_bikes_category', fields: ['category'] });
  },
});

documentSeeds.define({
  connection: 'main',
  environments: ['development', 'test'],
  version: 1,
  name: 'demo-bikes',
  run: async (db) => {
    await db.collection('bikes').upsert('bike-urban-3', { name: 'Velo Urban 3', category: 'city' });
  },
});
```

- **History.** `leyyo_migrations` in each store, made when missing: a document per step, keyed
  `migration:1` or `seed:1`, with `kind`, `version`, `name`, `appliedAt` and `durationMs`. A step in
  the history that no longer exists is a warning.
- **One pod.** `migrateLock` of `@leyyo/migrate` holds the run: the lock `migrate:<tech>/<name>`
  in the lock store the application attaches, `LockRecords.create().configure({ store: 'main' }).attach()` of
  `@leyyo/lock-records` or `LockCache.create().configure({ cache: 'main' }).attach()` of `@leyyo/lock-cache` on Redis
  (2026-12-02; a lease document in the same collection before, judged by the clocks of the pods). It is judged by the
  clock of the lock store, renewed every 20 seconds (a lease lasts 60) and freed at the end.
  Another pod waits up to 5 minutes, then fails with `MigrateLockTimeoutError`; the lock of a pod
  that died is taken once its lease ends. A lock lost before a step (`MigrateLeaseLostError`)
  stops the run. A run without a lock store stops with a developer error that names what to attach.
- **No transaction.** A document store has none across collections and indexes, so a failing step
  may leave part of its work done (and not recorded). Write steps that may run again:
  `ensureCollection`, `ensureIndex` and an `upsert` by key do.
- **Data changes on read.** A change of the shape of records stays lazy where it can (the
  `upgrades` of `@leyyo/entity`, applied when a record is read); a step is for indexes, collections
  and a backfill that must be complete.

## Running

| How                             | What                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| `leyyo run document.migrate`    | the migrations of every attached store that has some (`leyyo migrate document`)      |
| `leyyo run document.seed`       | the seeds of `DEPLOY_ENV` of every attached store that has some                      |
| `... --mongodb`                 | only the MongoDB store `main`                                                        |
| `... --couchbase reports`       | only the Couchbase store `reports`; `--<tech> [name]` may repeat                     |
| `DOCUMENT_MIGRATE_ON_START`     | migrations at start (`leyyo start --migrate`), off by default                        |
| `DOCUMENT_SEED_ON_START`        | seeds at start (`leyyo start --seed`), off by default                                |
| `DOCUMENT_MIGRATE_SHOULD_CHECK` | with `DOCUMENT_MIGRATE_ON_START` off, a check of the history at start, on by default |
| `documentMigrate.migrate()`     | the same from code, with the arguments of the task; `.seed(...)`                     |

At start, the migrations run at bootstrap right after `DocumentHost` has checked the config of the
stores and opened the eager ones, and the seeds at the end of bootstrap, after every other bootstrap
hook but the seeds of the other areas; both before the ready stage, where servers start to listen.
They open only the stores they have steps for: a store left for its first call (`@leyyo/document`,
"When a store opens") that has no migration or seed stays closed and opens on its first call
later.

A store attached after the migrations of the start ran gets its steps in the same start: one
attached inside a bootstrap hook is migrated (or checked) and seeded at the end of bootstrap,
before the ready stage; one attached inside a ready hook at `verify`, after every ready hook and
before the application counts as running; its migrations always before its seeds, and a failing
step stops the start (document-t318). A store attached while the application runs gets nothing by
itself, because no start is left to fail: the application runs them and handles the error,
`await documentMigrate.migrate(['--mongodb', 'tenant-7'])`, then `documentMigrate.seed(...)`.

An optional store (`.optional()`) that is down at start stops nothing: the other stores get their
steps, a warning is logged, and its own run when it is back, the migrations before the seeds,
retried until they succeed (document-t347). A required one that is down stops the start
(document-t348). A missing lock store stops the start also while
the optional one is down (document-t349).

The application is told so, once per store: a developer warning,
`leyyo.document.migrate.late.source`, with the name (`connection`), the `driver`, what the start would
have run (`skipped`: `migrations`, `seeds`) and the call that runs it as its `fix`. It is logged
when at least one of `DOCUMENT_MIGRATE_ON_START` and `DOCUMENT_SEED_ON_START` is on (with both off
nothing runs at start either), never for one attached during the start, and never in a task.
Nothing is run, nothing is opened and nothing is counted for it: the pending steps are known only
from the history, which needs an open store. An application that attaches stores while it runs
on purpose (a tenant per store) and migrates them itself silences the key in its settings
(the warning settings of `@leyyo/core`). The warning needs `@leyyo/core` 2.0.270 or later, for `observe` of its attach watch (sql-t461, an id of the sql block; decided
2026-12-23 by proposal, by the session that works the todo, not by the user yet).

Where the migrations do not run at start (`DOCUMENT_MIGRATE_ON_START` off, and not a task),
`DocumentMigrateHost` checks them instead (`DOCUMENT_MIGRATE_SHOULD_CHECK`, on by default;
`documentMigrate.check()` from code): it reads `leyyo_migrations` of every store that has
migrations without the lock (`DocumentMigrateTarget.applied()`, which never creates the
collection), and logs the warning `The history has steps the code does not` (with `versions` and
the code's `latest`) when the history holds a step the code lacks, so a pod of an older image says
its schema is ahead of it (document-t274). A store that refuses to read a missing collection fails
the read, which is logged at `debug`. The check opens such a store at start like the migrations
would; turn it off where a store must stay closed until its first call.

## Testing

In tests the lock takes the memory store of `@leyyo/lock`: `locks.attachMemory()`
before, `locks.$testReset()` after each test.

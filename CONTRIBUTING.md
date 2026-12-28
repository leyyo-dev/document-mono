# Contributing

Leyyo monorepo of document stores (the leyyo `mon` rules). The base package `@leyyo/document` lives in
`workspaces/base`; every driver is `@leyyo/document-{role}` in `workspaces/{role}`. The root
`workspaces` field lists them in build order. The developer tools (version, commit, publish,
banner) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.
`workspaces.md` lists the drivers planned; `docs/design.md` holds the design and its decisions,
`docs/todo.md` of leyyo/common-mono the later phases.

The repository is the DI layer of document stores and their drivers, nothing more: connections,
the pool, the lifecycle, the query AST and the drivers. It knows nothing of what callers build on
it (leyyo/entity-mono's repositories, for one); their needs come here as plain store features,
never as references to them.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/document` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported only from its `/sdk`
  entry (`@leyyo/document-mongodb/sdk`), never from its main entry: a driver loads its library with
  `await import(...)` when a store opens (a cached loader per driver, `src/<driver>-sdk.ts`; Cosmos
  DB and CouchDB import it in their open; types with `import type`), so importing it loads nothing (the leyyo
  `dsr.3.8` rule). Error mapping needs no loaded SDK: before the load no error can be one of its
  classes.
- Relational databases are not document stores: there is no driver on them here
  (`docs/design.md` section 2).
- There is no `document-contracts` and no `document-types`.
- Inside this repository packages resolve to their source through the `@leyyo/document-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Document stores are not providers (`prv.6.1`); the drivers follow the leyyo `dsr` rule. A
  driver `Document{Driver}` extends `DocumentBase<N, O, C>` and `DocumentCollection`, its setup
  `Document{Driver}Setup` extends `DocumentSetup`; it has an options type with `scanLimit`, an
  on-demand config class `Document{Driver}Config` (`DOCUMENT_{DRIVER}_*`, the library's own
  variables as aliases, never for secrets) and its FQN. `.configure(...)` takes the options or the
  config, `.native(...)` the library's own options; `.attach()` adds the store to the pool
  (`documents.get(name)`, `main` without a name), and `DocumentHost` reads every config at
  bootstrap and registers the stores with `connections` of `@leyyo/core`: a store is `outbound`
  (`static direction`), so it opens on its first call (`ensureOpen` through `documentCalls`) or on
  `connect()`, at bootstrap only when eager (`eager` of the options, `DOCUMENT_{DRIVER}_EAGER`, the
  area's `DOCUMENT_EAGER`, which wins); the memory store is eager by default
  (`static defaultEager`). Tests that need an open at bootstrap configure `eager: true`. The
  memory store, `DocumentMemory`, has no config.
- Hooks (`docs/hooks.md` of leyyo/common-mono): `documents.hook(...)` adds to the
  `HookSet<DocumentHook>` of `src/hooks.ts`. The base's `connect()` calls the driver's `open()` and
  sends `opened` through `sourceHookTool` the first time it is open; `close()` calls the driver's
  `shut()` and sends `closed`. Drivers implement `open` and `shut`, never `connect` or `close`.
  `documents.$testReset()` forgets the hooks too.
- A store's own hooks (`.hook(...)` of `DocumentSetup`, the one setup method that may repeat) go
  into a `HookSet` of that setup; it hands the set to the store with `$leyyo.setHooks(...)` right
  after the factory, so drivers need no code for it, and the base passes it as `own` to
  `sourceHookTool`. The base never checks the area's `isEmpty` itself: the hooks of every data
  source (`sourceHooks` of core) or the store's own may be there without the area's;
  `sourceHookTool` builds nothing when no hook would take the event. Tests that use `sourceHooks`
  reset it with `sourceHooks.$testReset()`.
- The connection fields of a driver's config (endpoint, URL, database, bucket, scope, container,
  user, password, key, region, project and the like) are `@Sealed()` (`dsr.9.1`); the scan limit
  is not.
- Every package registers itself with `packageGuard` in `src/leyyo/guard.ts`, the first import of its
  `index.ts`.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[document-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form (`same`, `like`, `error`, `anyOf`, `text`, `someOf`). Never Vitest's
  `expect`; ESLint asks for `test` and for an assertion in every test.
- The shared helpers come from `@leyyo/core/testing` (`testTool`: config sources, `codeOf`,
  `rejectionOf`, `settle`, a recording transport, `envOf` for the keys of a server suite) and
  `@leyyo/test/vitest` (`guardSuite` for every `guard.test.ts`, `dataSourceContractSuite` for the
  contract of the area in `workspaces/base/test/contract.test.ts`); they are dev dependencies of
  the root. The contract runs through a memory store that can fail to open (`test/flaky.ts`), with
  `infra: true`: the health checks and metrics go through the contracts of `@leyyo/core` into the
  recorder of `testTool.infra()`, never through `@leyyo/app-infra`.
- Every driver runs the shared suite of `@leyyo/document-testing` (`documentSuite`) against a real
  server when its address is set (`DOCUMENT_COUCHBASE_URL` and the rest of `DOCUMENT_COUCHBASE_*`;
  the bucket is `leyyo_test` unless `DOCUMENT_COUCHBASE_BUCKET` says otherwise;
  `DOCUMENT_MONGODB_URL`, a replica set, with the database `leyyo_test` unless
  `DOCUMENT_MONGODB_DATABASE` says otherwise; `FIRESTORE_EMULATOR_HOST`, the emulator's
  `host:port`; `DOCUMENT_DYNAMODB_ENDPOINT`, DynamoDB Local's `http://host:port`;
  `DOCUMENT_COSMOS_ENDPOINT` with `DOCUMENT_COSMOS_KEY`, an account or the emulator;
  `DOCUMENT_COUCHDB_URL` with `DOCUMENT_COUCHDB_USERNAME` and `DOCUMENT_COUCHDB_PASSWORD`, a
  database per store named after it), and is
  skipped otherwise. The values of the local containers (`ly-couchbase`, `ly-mongo`,
  `ly-firestore-emulator`, `ly-dynamodb`, `ly-cosmos`, `ly-couchdb`) are in the Env blocks of the leyyo catalog,
  `test-containers/README.md` of leyyo/docker-compose; start one with
  `docker compose -f ~/projects/leyyo/docker-compose/test-containers/compose.yaml --profile <name> up -d`.
- A run against the real servers is recorded in `docs/real-runs.json`: every suite gated on a
  server's keys says what it runs against (`vitestKit.useRealRun(...)` of `@leyyo/test/vitest`,
  first in its `describe`). Record with a full run, the server keys set and `LEYYO_REAL_RUNS=1`
  (`LEYYO_REAL_RUNS=1 npm test`), never with a filter (`-t`, one file): the line counts the tests
  that ran. Without the switch nothing is written.
- A store whose server is too heavy for the local Docker host (the Cosmos DB emulator) checks its
  query compiler as text in unit tests; its shared suite runs when an account is at hand.
- The local Couchbase is shared with other projects: tests use only the `leyyo_test` bucket,
  never `infra` or `infra_test`.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of each package it changes and leaves the others as they are. Stage the files (`git add`), then `leyyo commit "<message>"` raises the build number of the changed packages when needed (`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook (`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves the version of a package that did not change.

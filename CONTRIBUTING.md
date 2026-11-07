# Contributing

Leyyo monorepo of document stores (the leyyo `mon` rules). The base package `@leyyo/document` lives in
`workspaces/base`; every driver is `@leyyo/document-{role}` in `workspaces/{role}`. The root
`workspaces` field lists them in build order. The developer tools (version, commit, publish,
banner) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing a CI runs needs it.
`workspaces.md` lists the drivers planned; `docs/design.md` holds the design and its decisions,
`docs/todo.md` the later phases.

The repository is the DI layer of document stores and their drivers, nothing more: connections,
the pool, the lifecycle, the query AST and the drivers. It knows nothing of what callers build on
it (leyyo/entity-mono's repositories, for one); their needs come here as plain store features,
never as references to them.

## Dependencies

- `@leyyo/core` comes from the registry (leyyo/common-mono publishes it). It is a peer dependency
  of every package, and a dev dependency for its own tests.
- `@leyyo/document` is a peer dependency of every driver, linked with `"*"` as a dev dependency.
- The library of a driver is installed by that driver only and re-exported from it.
- A driver on a system another Leyyo package already connects to builds on that package instead, as
  a peer dependency: `document-postgres` on `@leyyo/sql-postgres` (a database of its pool).
- A driver on a relational database keeps every collection in a table `(key, value, cas)`, the
  layout of `document-postgres`; `docs/design.md` section 2.
- There is no `document-contracts` and no `document-types`.
- Inside this repository packages resolve to their source through the `@leyyo/document-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.

## Code

The code rules of leyyo/common-mono's `CONTRIBUTING.md` apply here as they are: English, JSDoc on
every export, `.ts` extensions in relative imports, `import type`, full strictness, no `any`,
standard TC39 decorators, `@leyyo/core` imported first.

- Document stores are not providers (`prv.6.1`): a driver extends `DocumentStore` and
  `DocumentCollection`, its setup `DocumentSetup`; `.attach()` adds the store to the pool
  (`documents.get(name)`), and `DocumentHost` opens and closes them with the lifecycle.
- Every package registers itself with `packageGuard` in `src/guard.ts`, the first import of its
  `index.ts`.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, with hierarchical ids.
- Every driver runs the shared suite of `@leyyo/document/testing` (`documentSuite`) against a real
  server when its URL is set (`COUCHBASE_URL` and the rest of `COUCHBASE_*`; the bucket is
  `leyyo_test` unless `COUCHBASE_BUCKET` says otherwise; `MONGODB_URL`, a replica set, with the
  database `leyyo_test` unless `MONGODB_DATABASE` says otherwise; `POSTGRES_URL`,
  `postgres://user:password@host:5432/database`; `FIRESTORE_EMULATOR_HOST`, the emulator's `host:port`;
  `DYNAMODB_ENDPOINT`, DynamoDB Local's `http://host:port`), and is skipped otherwise.
- The local Couchbase is shared with other projects: tests use only the `leyyo_test` bucket,
  never `infra` or `infra_test`.

## Before committing

`npm run check` must pass. Every commit raises the version, the same in every workspace:
`leyyo commit "<message>"` raises the build number when needed. The pre-commit hook
(`leyyo guard`) refuses a commit whose version is not greater than the one in `HEAD`.

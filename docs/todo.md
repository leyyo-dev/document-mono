# Later phases

- Done on 2026-11-07: conditions on elements of a list are `any` (a `tags[].id` syntax for list
  filters is a caller's, e.g. leyyo/entity-mono's); `find({ select })` returns some paths only,
  pushed down by every driver; `collection.ensureCollection()` creates a collection on every store.
- **Collection command**: a command (with leyyo/cli-mono) that calls `ensureCollection` and
  `ensureIndex` for what a caller defines; which collections and indexes those are is the
  caller's (leyyo/entity-mono's) business.
- **More drivers**: the rest of `workspaces.md`; the base of `docs/design.md` section 1
  is built, Firestore, DynamoDB and Cosmos DB done; CouchDB only
  when a project needs one (`docs/design.md` D6).
- **Couchbase against the local server** (postponed by the user on 2026-11-07): the shared suites
  of `@leyyo/document-couchbase` have not run since the scan path, the metrics and the unique
  suite came in; run them with `COUCHBASE_URL` and the credentials of the local Couchbase, in
  `leyyo_test` only.
- **Cosmos DB against an account** (postponed by the user on 2026-11-07): the shared suite of `@leyyo/document-cosmos` has run only as
  text checks of its SQL; run it with `COSMOS_ENDPOINT` once an account (or a lighter host for the
  emulator) is at hand.
- **DynamoDB through indexes**: queries on a global secondary index (`Query` instead of `Scan`) when
  a condition names its key; `ensureIndex` creates nothing until then.

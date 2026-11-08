# Later phases

- [1][mid] **Collection command**: a command (with leyyo/cli-mono) that calls `ensureCollection`
  and `ensureIndex` for what a caller defines; which collections and indexes those are is the
  caller's (leyyo/entity-mono's) business.
- [2][nth] **More drivers**: the rest of `workspaces.md`; CouchDB only when a project needs one
  (`docs/design.md` D6).
- [3][mid] **Couchbase against the local server** (postponed by the user on 2026-11-07): the
  shared suites of `@leyyo/document-couchbase` have not run since the scan path, the metrics and
  the unique suite came in; run them with `DOCUMENT_COUCHBASE_URL` and the credentials of the
  local Couchbase, in `leyyo_test` only.
- [4][acc] **Cosmos DB against an account**: the shared suite of `@leyyo/document-cosmos` passes
  on the Linux emulator (`vnext-preview`, `my-cosmos`, 2026-11-07), which is a separate
  implementation on PostgreSQL. Run it once on a real account (`DOCUMENT_COSMOS_ENDPOINT`,
  `DOCUMENT_COSMOS_KEY`): the ETag on a batch delete, the read checks by patch (`docs/design.md`
  section 3) and `BETWEEN` in parentheses were seen only there.
- [5][low] **DynamoDB through indexes**: queries on a global secondary index (`Query` instead of
  `Scan`) when a condition names its key; `ensureIndex` creates nothing until then.

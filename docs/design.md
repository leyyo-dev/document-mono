# Design

## 1. Drivers whose stores answer less than the query AST

Status: D1 to D5 built on 2026-11-07 in the base, with `canOrder` given the native conditions
too; D6 and D7 in the Firestore and DynamoDB drivers.
The questions of 1.4 are decided.

### 1.1 The problem

`@leyyo/document` has one query AST: 32 operators, `any` over list elements, order, `limit` and
`offset`, `count`, groups with `count`, `sum`, `avg`, `min`, `max` and HAVING. The three drivers
written first (Couchbase, MongoDB, and PostgreSQL until section 2) compile all of it into their own query language,
so every query runs in the store.

The next stores of `workspaces.md` cannot do that. Their callers get the same AST all the same: a
caller may pass on the filters of a list endpoint (`pag`, chosen by the end user) as they are, and
may write several documents in one `transaction`. The package is the DI layer and its drivers
only; what a caller builds on it lives elsewhere.

### 1.2 What each store does natively

|                  | Firestore                                                                                   | DynamoDB                                                                                                          | Cosmos DB (NoSQL)                             | CouchDB                                            |
| ---------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------- |
| conditions       | `==`, `!=`, ranges, `in` (≤ 30), `not-in` (≤ 10), array-contains(-any), `starts` as a range | `=`, `<>`, ranges, `BETWEEN`, `IN`, `begins_with`, `contains`, `attribute_(not_)exists`, `attribute_type`, `size` | nearly all, `RegexMatch`, `EXISTS` subqueries | Mango: nearly all, `$regex`, `$elemMatch`, `$type` |
| missing          | `ends`, `contains`, `matches`, `not-starts`, `any`, object `exists`                         | `ends`, `matches`, `any`, object `exists`                                                                         | nothing in conditions                         | `ends`/`contains` only through `$regex`            |
| order and offset | yes, with composite indexes; `offset` reads and bills the skipped ones                      | no: only the sort key of one partition; a scan for the rest                                                       | yes; several keys need a composite index      | yes, with an index                                 |
| count            | `count()` with the filters                                                                  | `Scan` with `Select: COUNT`, which still reads everything                                                         | yes                                           | no; views                                          |
| groups           | `count`, `sum`, `avg` without `groupBy`                                                     | no                                                                                                                | `GROUP BY` with aggregates                    | map/reduce views only                              |
| transactions     | yes, all reads before all writes, retried                                                   | `TransactWriteItems` (≤ 100 items, conditions), not interactive                                                   | only inside one partition key                 | none                                               |
| CAS              | update time as a precondition                                                               | a version attribute in a condition                                                                                | `_etag`, `If-Match`                           | `_rev`                                             |
| key limits       | ≤ 1500 bytes, no `/`                                                                        | ≤ 2048 bytes                                                                                                      | ≤ 255 chars, no `/ \ ? #`                     | not starting with `_`                              |
| local server     | Firestore emulator (Docker)                                                                 | DynamoDB Local (Docker)                                                                                           | Linux emulator (preview on arm64)             | `couchdb` image                                    |

### 1.3 Decisions proposed

#### D1. One evaluator of the AST, in the base

The memory store already evaluates the whole AST in JavaScript (`matchesWhere`, `compare`, the
grouping of `readGroups`). It moves out of `testing/memory.ts` into the base as `DocumentMatcher`
(exported instance `documentMatcher`): `matches(value, where)`, `compare(a, b, orderBy)`,
`group(values, query)`. The memory store uses it; so does every driver for what its store cannot
do. Its semantics are those of `DocumentCondition`, which the shared suite already fixes, so a
condition gives the same answer in the store and in the evaluator.

#### D2. A driver splits the conditions; the base runs the rest over a scan

Three protected hooks of `DocumentCollection` (a fourth in D4), with defaults that keep today's drivers unchanged:

```ts
/** What the store answers exactly, and the rest the base checks; all native by default. */
protected splitWhere(where: readonly DocumentWhere[]): { native: DocumentWhere[]; rest: DocumentWhere[] };
/** Whether the store orders and windows this query itself; true by default. */
protected canOrder(orderBy: readonly DocumentOrder[]): boolean;
/** The documents that match the native conditions, in batches, unordered. */
protected scan(native: readonly DocumentWhere[], isConsistent: boolean): AsyncIterable<DocumentRecord>;
```

- `find`: when `rest` is empty and `canOrder` holds, `readQuery` as today. Otherwise the base reads
  `scan(native)`, keeps what matches `rest`, sorts with the evaluator and cuts the window.
- `count`: `readCount` when `rest` is empty, otherwise the same scan.
- `aggregate`: `readGroups` when `rest` is empty and `canGroup` holds (D4), otherwise the scan
  grouped by the evaluator.
- `native` must find at least the documents of the conditions it stands for: a driver may move a
  condition to `rest` and keep a looser one in `native` (Firestore: `starts` as `>= p` and `< p` followed by U+10FFFF, exact unless the
  string goes on with that noncharacter).

#### D3. A scan has a limit

A scan holds the matching documents in memory, so a store has a scan limit: at most this many
documents read per call, 10 000 by default, set in the options (`scanLimit`, a field of
`DocumentOptions`, so every driver has it; `0` refuses every scan).

- Past the limit the call fails with `DocumentScanLimitError` (a new class of the base, extending
  `UnprocessableContentError`, 422): the query is too wide for this store; narrow it or index it.
  It is the caller's query, so not a developer error; a caller may turn it into its own error.
- The first scan of a shape (collection, operators, order) logs `info` once per process, with the
  conditions that went to `rest`, so a developer sees which filters are not native.

#### D4. Groups

No new capability flag: whether the store groups a query is a fourth hook, like `canOrder`.

```ts
/** Whether the store runs this query of groups itself; true by default. */
protected canGroup(query: DocumentGroupQuery): boolean;
```

Couchbase, MongoDB and the memory store keep the default. Firestore says yes only
for `count`, `sum` and `avg` without `groupBy` and HAVING; DynamoDB never. `DocumentCapabilities`
stays as it is.

#### D5. Buffered transactions

Firestore wants every read before the first write; DynamoDB has no interactive transaction at all.
Both get the same shape from a base helper, `BufferedTransaction`:

- `get` reads at once (through the driver) and remembers the CAS; a key the transaction already
  wrote reads as written (inserted or replaced value, `undefined` after a remove).
- `insert`, `replace` and `remove` are queued, not sent.
- When the work returns, the driver commits the queue atomically with preconditions: an insert
  only where there is no document, a replace or remove only under the CAS it read; DynamoDB also
  checks the documents only read (`ConditionCheck`). A failed precondition is
  `DocumentExistsError` or `DocumentChangedError`, as today, only at the commit instead of at the
  call.
- Limits stay the store's: DynamoDB 100 items per transaction; past it,
  `leyyo.document.dynamodb.transaction-too-large` (a developer error: the work is too big, not the
  data).

#### D6. Stores without transactions

CouchDB has none: it reports `hasTransactions: false`, and `transaction` fails with
`leyyo.document.no-transactions`. A caller that needs transactions checks
`capabilities.hasTransactions` when it resolves its store. Cosmos DB was here too until section 3
gave it transactions inside one partition key value.

#### D9. The CAS of a read inside a transaction (2026-12-23, record-53)

`tx.get` gives the record with the CAS a read outside the transaction gives, in every driver: a
caller compares it with a revision it holds (the transaction view of leyyo/record-mono refuses a
stale one so). The Couchbase transaction gave the record without it (the SDK's
`TransactionGetResult` has the CAS; the driver left it out), so every revision looked stale
there; MongoDB and the buffered transactions always gave it. `document-t317` of the shared suite
holds it for every driver with transactions.

#### D7. Keys

The base keeps its rule (not empty, at most 250 bytes, any characters). A driver whose store
limits keys maps them reversibly to its own ids, so callers never see it: Firestore and Cosmos
encode `/` (and Cosmos `\`, `?`, `#`) with percent escapes and `%` itself; CouchDB needs no
mapping, since its ids are `{collection}:{key}` and never start with `_` (section 9). `get`, `find` and the transaction return the original key.

#### D8. Order of work

1. The base: `DocumentMatcher` (D1), the hooks and the scan path (D2), the scan limit and its
   error (D3), `canGroup` (D4), `BufferedTransaction` (D5). The memory store moves onto the
   matcher. The shared suite gains tests that run the scan path on the memory store (a memory
   collection that sends every condition to `rest`), so the evaluator path passes the same
   suite.
2. `@leyyo/document-firestore`, against the emulator.
3. `@leyyo/document-dynamodb`, against DynamoDB Local; one table per collection, the key as the
   partition key.
4. Cosmos DB and CouchDB only when a project asks for them (D6); CouchDB was built on
   2026-12-16 at the user's request (section 9).

### 1.4 Questions, decided

1. The scan limit: on, 10 000 by default (decided on 2026-11-07, the user left it to the
   maintainer). A store whose callers must never scan sets `scanLimit: 0`.
2. Stores without transactions: Cosmos DB is written (`@leyyo/document-cosmos`, 2026-11-07)
   and has transactions since section 3; CouchDB stays in `workspaces.md` until a project needs
   it.
3. Unique indexes: decided and built on 2026-11-07. `DocumentIndex.unique`; MongoDB
   and the memory store enforce it and report `hasUniqueIndexes: true`, the other stores refuse
   it; a duplicate is `DocumentExistsError` with `index` in its params; `documentUniqueSuite`
   checks every driver.

## 2. No drivers on relational databases

Status: decided by the user on 2026-11-07, the same day `@leyyo/document-postgres` was written
and published (4.1.17 to 4.1.21, which stay on the registry); it was removed from the repository.

- PostgreSQL, MySQL, MSSQL and Oracle are SQL databases, not document stores: this repository has
  no driver on them. Storing documents in their tables, with the `(key, value, cas)` layout, is the
  business of leyyo/entity-mono's adapters on `@leyyo/sql-*`.

## 3. Cosmos DB: one container, transactions inside a partition

Status: decided by the user on 2026-11-07 for leyyo/entity-mono, whose records are written with
their unique keys, trash records and outbox events in one transaction; built the same day and
run against the Linux emulator (`vnext-preview`).

### 3.1 The problem

A transactional batch of Cosmos DB stays inside one partition key value of one container, with at
most 100 operations and 2 MB. With a container per collection partitioned by `/id`, no
transaction could hold two documents, so the driver reported `hasTransactions: false`.

### 3.2 Options weighed

1. **One container per store, a partitioner (chosen).** Every collection lives in one container
   partitioned by `/pk`; the setup's partitioner gives each document its value. A transaction may
   span collections, within one value.
2. One container, one fixed value for every document: every transaction works, but the store is
   one logical partition (20 GB, about 10 000 RU/s).
3. A container per collection and transactions built in the client (locks, intents, rollback):
   readers see half-applied writes, and every write costs several requests.
4. No transactions here; Cosmos DB's MongoDB API (vCore) through `@leyyo/document-mongodb`.

### 3.3 Decisions

- **Layout.** A store has one container (`container` of the options, `DOCUMENT_COSMOS_CONTAINER`,
  `documents` by default), partitioned by `/pk`. An item is `{ id, pk, c, k, v }`: `c` the
  collection, `k` the key, `v` the body; the id is `{collection}:{key}`, hashed when Cosmos DB
  would refuse it (D7). Every query of a collection has `c = @collection`.
- **Partitioner.** `partitioner: (collection, key) => string` of `.native(...)`, the same value for a
  key every time; without one, every document has `_` (option 2). A partitioner that gives no
  string, or an empty one, is `leyyo.document.cosmos.invalid-partition`. Point reads and writes
  name their partition; queries go across partitions.
- **Transactions.** The work runs on `BufferedTransaction` (D5) and commits as one
  transactional batch: an insert is a create, a replace or remove goes under the ETag it read.
  Documents of more than one partition key value are refused before anything is sent
  (`leyyo.document.cosmos.cross-partition`); past 100 documents, or 2 MB,
  `leyyo.document.cosmos.transaction-too-large`; a collection of another store,
  `leyyo.document.cosmos.foreign-collection`. All three are developer errors: the shape of the
  work is wrong, not the data.
- **Reads checked.** A document read and not written is checked under its ETag: the batch
  ignores the ETag of a read (seen on the emulator), so the check is a patch that sets `k` to its
  own value under the ETag. The body stays, but the ETag changes, so a caller holding the old one
  then gets `DocumentChangedError`. A document missing when read is not checked; an insert of it
  still fails when it exists.
- **Limits** a caller lives with: 20 GB per partition key value, 100 documents and 2 MB per
  transaction.
- **Sorts** (2026-11-14). The key `k` is the last sort key of every query, as in the other
  drivers, so pages never overlap or skip a document. A sort by a path is then two keys and needs
  a composite index of the container (the path in its order, then `/k` ascending; since
  2026-12-24 `/k` in the direction of the last path, section 13). A query that
  no index serves (Cosmos DB answers 400) is `leyyo.document.cosmos.missing-composite-index`, a
  developer error whose `fix` gives the index for the indexing policy; there is no scan path for
  it, since the scan would hide a missing index behind slow, billed reads.
- **An insert of a taken key on the emulator** (2026-12-23, document-312; decided by Claude). The
  service answers a create of a taken id with 409 (`DocumentExistsError`). The Linux emulator
  (`vnext-preview`, build of 2026-10-19) answers it with a 500 of its own gateway (a PostgreSQL
  error text, `cannot drop portal ... while it is being set up`): no sub status, no error code but
  `InternalServerError`, and none of the service's headers. Its transactional batch still answers
  409, so only the single create is hit (`insert`, and the first `increment` of a counter that
  another caller made meanwhile). Nothing in that answer says "taken", so the driver asks: after
  a 500 without an activity id (`x-ms-activity-id`, which every answer of the service carries,
  also a failed one) it reads the key, and a document there makes the error `DocumentExistsError`;
  a free key, or a read that fails, leaves the 500 as it came (`DocumentStoreError`). A 500 of
  the service is never read again, so the real path costs nothing more. Refused: matching the
  emulator's error text (it is PostgreSQL's, and changes with the build); inserting through a
  batch of one (it changes the write path of the service for a fault of the emulator); reading
  after every 500 (after a 500 of the service the write may have landed, and the caller's own
  document would be reported as taken). A proxy in front of the service that answers a 500 of
  its own after the write landed is the one case left where the caller's own document reads as
  taken.

## 4. Collections and indexes are made by their callers

Closed on 2026-11-12 (todo [1]): no command of its own here. `ensureCollection` and `ensureIndex`
are called for what a caller defines, and the caller knows which: leyyo/entity-mono's task
`entity.schema` (`leyyo run entity.schema [--dry-run] [--store <name>]`, a task of `@leyyo/core`
run by the application) plans every collection and index of its repositories and calls them on
each store, the document stores of `@leyyo/record-document` (leyyo/record-mono) among them. A project that uses
`@leyyo/document` without entities defines its own task the same way (`tasks.define(...)`, calling
`ensureCollection` and `ensureIndex` of its connections).

## 5. List indexes

Built on 2026-11-13. `DocumentIndex.isList` indexes the elements of one list field, for
`intersects` and `includes`; it takes one field, no `unique` and no `where`, else
`leyyo.document.invalid-list-index` (the base checks it before any driver).

- Couchbase makes an array index, `DISTINCT ARRAY v FOR v IN <field> END`. Its planner uses one
  only for a predicate that iterates the field, so `intersects` is
  `ANY v IN x SATISFIES v IN $values END` (iterating the values, `ANY _v IN $values SATISFIES _v IN x END`,
  gives the same result but always scans), and `includes` puts the same `ANY` before its `EVERY`:
  with one value or more, a list holding them all has an element among them. `EXPLAIN` on the
  local Couchbase shows an `IndexScan3` of the index for both (the server test `document-t127`).
  `not-intersects` and `not-includes` are their negations and scan.
- MongoDB: a plain index of a list field is a multikey index, so nothing differs.
- Firestore and Cosmos DB index the elements of lists by themselves, DynamoDB scans, the memory
  store needs no index: they make nothing, as they do for other indexes they need not make.

## 6. Which errors take a store down

Decided by the user on 2026-11-15, for every data source of leyyo. `connections` of `@leyyo/core`
marks an optional store down for every `ServiceUnavailableError` it is told of, and fails every
operation at once until a background probe opens it again (1 s to 30 s apart). Only errors of the
store are told: an error thrown by the work of `transaction(...)` (a 503 of another service, say)
comes out as it was thrown and never marks the store down or up (2026-11-24). So only a store that
cannot be reached is `DocumentUnavailableError` (503): a refused or broken connection, a failed DNS
lookup, a server or a service that is down. A busy moment never takes the store down:

| What happened                                       | Error                         | Status |
| --------------------------------------------------- | ----------------------------- | ------ |
| throttling, a rate limit, a quota, a busy server    | `DocumentQuotaError`          | 429    |
| a call ran out of time on a connection that answers | `DocumentTimeoutError`        | 504    |
| the engine stopped a regular expression (MongoDB)   | `DocumentRegexLimitError`     | 422    |
| another write or transaction got in the way         | `DocumentConflictError`       | 409    |
| refused credentials                                 | `DocumentAuthenticationError` | 500    |

Each driver maps its library's errors so:

- DynamoDB: `ThrottlingException`, `ProvisionedThroughputExceededException`,
  `RequestLimitExceeded` and a transaction cancelled for throttling are quota; a transaction
  cancelled for a conflict with another one (no condition of the caller failed) is a conflict; the
  `TimeoutError` of the HTTP handler is a timeout when the socket had connected, unavailable when it
  did not or broke (`syscall`); refused credentials (`UnrecognizedClientException`,
  `InvalidSignatureException`, `ExpiredTokenException`, ...) and `AccessDeniedException` are
  authentication, also at open, but for the table of the ping, where a refused grant is a store
  that was reached (2026-12-25);
  socket errors stay unavailable; `ServiceUnavailable` and a 503 are quota (a busy moment),
  `InternalServerError` and other 5xx a `DocumentStoreError` (`dsr.10.1`, 2026-11-15). Keys a
  throttled table leaves unprocessed in `BatchGetItem` (`getMany`) are asked again with
  `retryTool` of `@leyyo/util-retry` (50 ms doubling up to 1 s, full jitter, 8 times again at
  most); then the read fails with `DocumentQuotaError` (2026-11-15).
- Cosmos DB: 429 and 503 are quota, 408 and the SDK's `TimeoutError` a timeout, 449 (retry with) a
  conflict, 500 a `DocumentStoreError`; a failed operation of a transactional batch maps the same
  way (2026-11-15). 401, and 403 at open, are authentication (2026-12-25).
- CouchDB: refused credentials fail the open as authentication and are kept for 2 minutes, not sent
  again: the lockout of CouchDB is per account, and any use of a closed store opens it
  (2026-12-25).
- Firestore: `RESOURCE_EXHAUSTED` is quota, `DEADLINE_EXCEEDED` a timeout, `ABORTED` a conflict,
  `UNAUTHENTICATED` authentication; `UNAVAILABLE` stays unavailable.
- Couchbase: `TimeoutError` and its subclasses are a timeout, `AmbiguousTimeoutError` with
  `isAmbiguous: true` in the params (the write may have happened); `RateLimitedError`,
  `QuotaLimitedError` and `TemporaryFailureError` are quota; `ServiceNotAvailableError` and
  `RequestCanceledError` stay unavailable. At connect a timeout still means the cluster cannot be
  reached. The SDK reports a cluster lost after that as timeouts too, so a timeout makes the store
  ping in the background (at most every 10 s); only when no node of any service answers is it
  reported down. A busy moment still never takes it down (2026-12-25).
- MongoDB: `MongoOperationTimeoutError`, `MongoNetworkTimeoutError` (`socketTimeoutMS`) and the
  driver's `MongoWaitQueueTimeoutError` (`waitQueueTimeoutMS`) are a timeout (2026-11-16); network,
  server selection and closed errors
  stay unavailable. At connect a timeout means unavailable, and so does a failed DNS lookup of a
  `mongodb+srv` URL, which was a `bad-settings` developer error before and stopped the start even
  of an optional store: an error with a network code of `networkErrors` of `@leyyo/core`
  (`ENOTFOUND`, `EAI_AGAIN`, `ECONNREFUSED`, ...), also in its `cause` or `errors`, and the
  node:dns codes `ETIMEOUT` and `ESERVFAIL`.

Each store has `mapError(e, op)`, the mapping its calls use, so the tests check it without a server.

### Time limits (dsr.10.3, 2026-11-16)

Every driver has a default ceiling on its calls, a tuning field of its config that only stops a
caller from waiting forever: DynamoDB `connectTimeoutMs` 5 s and `requestTimeoutMs` 30 s; MongoDB
`socketTimeoutMs` 5 min and `acquireTimeoutMs` 10 s (the driver of MongoDB 7 has no limit of a
whole operation, so the socket and the pool are bounded); Cosmos DB `requestTimeoutMs` 60 s;
Couchbase `kvTimeoutMs` 10 s and `queryTimeoutMs` 5 min. A value of the options wins over the same
option of `.native(...)`, which wins over the default; `0` turns a limit off where the library
allows it (MongoDB, DynamoDB) and keeps the SDK's own default where it has no "no limit" (Cosmos DB,
Couchbase). Firestore bounds its open and `ping()` with `pingTimeoutMs` (10 s) and every call of a
collection (a read, a write, a query, a count, a group, an increment) with `requestTimeoutMs`
(60 s, the client's own deadline of a call on a key; `0` keeps only the per-call deadlines and
retries of the Google client, `gax`). The Google client has no time limit of a call besides those
deadlines and retries, so leyyo races the call against a timer: a call that runs out is
`DocumentTimeoutError`, a write with `isAmbiguous: true` (it may still happen on the server), and
the call left behind runs on until its gRPC deadline. The work of a transaction and a streamed scan
are not bounded (2026-11-24).

The limit of Cosmos DB is one of the whole call (2026-12-24; it was one of a request, and the SDK
sends a read that timed out up to 120 times more). The SDK has no such limit, and its internal
requests do not take the `abortSignal` of a call, so `CallLimit` races the call against a timer and
hands the timer's signal to every request through a request plugin of the SDK (`plugins`, an option
the SDK hides in its types): the SDK stops retrying on an aborted signal. Checked with
`@azure/cosmos` 4.10; document-t359 fails when a later version drops the plugins.

The other limits of a whole call (2026-12-25). MongoDB: `writeTimeoutMs` (30 s) races a write
against a timer (`withinLimit`), since the driver waits for the socket twice; a read races its
`maxTimeMS` and 500 ms. DynamoDB: `callTimeoutMs` (60 s) in a middleware of the SDK's first step, so
it holds for every command, all tries included; `queryTimeoutMs` (5 min) and the call's deadline
end the pages of a read. The item count of a scan has no ceiling of its own: `scanLimit` counts the
documents given to the base, and a lower one for the items read would refuse counts of large tables
that work today. Couchbase needs none: the SDK's `kvTimeout` and `queryTimeout` include its retries.
A write out of time carries `isAmbiguous: true`.
So does a MongoDB or Couchbase transaction whose commit had no answer.

A limit is taken from the options, then `.native(...)`, then the URL (MongoDB), then the default. A
config class therefore declares such a limit without a value: a default there is an option like any
other and beat the other two (2026-12-25, document-t382 to document-t387).

An open that is aborted ends at once in the base (`_openWithin`), for every driver, since most
libraries take no signal (2026-12-25, document-t381). The client lives in a field of its driver, so
`open` returns `DocumentOpened`: the base calls `keep()` for the open that still counts and `close()`
for a late one, which would otherwise replace the client of a newer open. A driver on this contract
needs a base that calls `keep()`. `_shutting` is cleared after it was assigned, not in the shut
itself: a driver whose `shut` throws in the call left a rejected promise there for good.

A call the client gave up on never goes on working on the server (2026-11-16): MongoDB queries (a
find, a count, a group) carry `maxTimeMS` from `queryTimeoutMs`, by default the socket limit less
500 ms above 5 s, since the MongoDB 7 driver sends no limit of its own and only `mongod` stops a
query on a closed connection; the Couchbase SDK sends its query timeout to the query service
(`timeout`, 500 ms less above 5 s); Firestore's gRPC deadlines reach the server (not its
`requestTimeoutMs`, which only ends the caller's wait); Cosmos DB and
DynamoDB end every request on the service side (5 s per page, 1 MB per request) and ask for no
further page after a failed one. A server-side `maxTimeMS` stop is `DocumentTimeoutError`.

`getMany` of the stores that read key by key (Couchbase, Cosmos DB) runs at most
`DOCUMENT_READ_CONCURRENCY` (32) reads at once (`readEach` of `DocumentCollection`).

`DocumentHost` logs a store that fails to close as a warning with its name; the others still close.
A store that has not closed within `DOCUMENT_CLOSE_TIMEOUT_MS` (8 s, below the 10 s core gives a
shutdown hook) is named once in a warning and goes on closing in the background (2026-11-16).

A `matches` regular expression the code allows (`isRegexAllowed`) is checked before it runs: one
that does not compile is `DocumentRegexInvalidError`, one outside the linear subset
`DocumentRegexUnsafeError`, both 422, since the value comes from a user (2026-11-16; before, an
expression that did not compile was a developer error, 500).

**Behaviour change: the linear subset and the state machine** (2026-12-02, document-220; the same
subset leyyo/entity-mono took for its callers on that day, now kept here once). The check of
2026-11-16 refused only a repeated group that repeats or has alternatives, a structural guess that
let `/a*a*a*a*a*a*a*b/` and `/(a?){28}a{28}/` through: minutes of a blocked event loop on the scan
path, which ran the expression on `RegExp`, and PCRE kept busy on MongoDB and Cosmos DB; a service
that handed a caller's expression to `@leyyo/document` itself was not bounded at all.
`linearPattern` (`src/linear-pattern.ts`, exported) is a list of what is allowed, not of what is
dangerous: literals, `.`, `\d` `\w` `\s` and their opposites, escaped punctuation, classes, one
repeat per atom (counts up to 100), `^` only first and `$` only last; at most one unbounded repeat,
only after `^` (one start, at most text-length ways to share the text); the varying repeats vary
in at most 16 ways together; a match takes at most 100 characters besides the unbounded repeat. So
any engine tries at most 16 × 100 steps per place of the text, and the subset means the same on
V8, PCRE and RE2. `queryCheck.pattern` refuses everything else (`DocumentRegexUnsafeError` with a
`reason`), so no driver ever gets another expression: MongoDB's `$regexMatch` and Cosmos DB's
`RegexMatch` get `atomicSource`, Couchbase's `REGEXP_CONTAINS` `source`. In the process
`DocumentPattern.test` runs it as a state machine, every state at once, in text × 100 steps; it
never reaches `RegExp` (compiled only to tell an expression that does not compile apart). For PCRE,
`atomicSource` writes `.` as `[^\n\r\u2028\u2029]` and a last `$` as `(?![\s\S])`, the forms the
wildcard patterns already use, so the stores answer as the process does. The trusted code of a
service loses the expressions outside the subset too: `isRegexAllowed` says a field may take an
expression, not that its value is trusted, and `@leyyo/document` cannot tell a value the code wrote
from one a caller sent. Tests: document-t222 to document-t226.

**Behaviour change: a regular expression query on MongoDB is bounded by the call** (2026-12-02,
document-221). A find, count or group with an expression sends as `maxTimeMS` the smaller of
`queryTimeoutMs` (or its default) and `callDeadline.remainingMs` (at least 1 ms, since 0 means
none); PCRE's own per-document stop (code 51156, `match limit exceeded`), which a subset expression
still reaches on a text of some 100 000 characters, is `DocumentRegexLimitError` (422) instead of
the driver's error as it was (500). The other stores: Couchbase runs RE2, linear, with
`queryTimeoutMs` per query (the time left of the call could go into the SDK's per-query `timeout`
the same way); Cosmos DB has no server-side limit of one query besides its 5 s per page (the SDK's
`abortSignal` only stops the client); DynamoDB and Firestore run the expression in the process, on
the state machine. Tests: document-t227 to document-t229.

## Range checks of the settings (2026-11-16)

Every time setting of a store (`*Ms`) is a whole number of milliseconds from 0 (no limit) to
2147483647, the longest timer of Node.js (a longer one, `Infinity` or `NaN` fires at once); a size
(`*Bytes`) a whole number from 0; `scanLimit` keeps its own check. `documentLimits` of
`@leyyo/document` checks them: options in code at `.attach()`, a config section at its load
(`validate`), with `leyyo.document.invalid-options`.

## 7. When a store opens (decided 2026-11-27, broker-308)

- `DocumentHost` reads and checks the options of every attached store at bootstrap, so a missing or
  wrong key stops the start whether the store opens then or not. It registers each with
  `connections` of `@leyyo/core` (`ConnectionSpec`: `open`, `probe`, `unavailable`, `direction`,
  `isEager`), hands the store its `Connection` (`$leyyo.setConnection`) and starts them: an eager
  store opens at bootstrap, any other is idle until its first call. A store is `outbound`
  (`static direction`): nothing inbound mounts on it (`leyyo.core.connections.inbound-on-outbound`).
- Every call of a store or a collection runs through `documentCalls`, which opens a store that is
  not open through `connection.ensureOpen()` (concurrent first calls share one open). `connect()`
  of an idle store goes through its state too, so its health check pings it from then on. The
  health check of an idle store is `UP` without a ping.
- Which store is eager: `DOCUMENT_EAGER` (`DocumentConfig`, `DOCUMENT_CONFIG`, for every store)
  wins; else the store's own `eager` (option, or `DOCUMENT_{DRIVER}_EAGER`,
  `DOCUMENT_{DRIVER}_{NAME}_EAGER` for a named one); else the driver's `static defaultEager`
  (`false` on `DocumentBase`, `true` for the memory store, which opens nothing real).
  `$leyyo.isEager()` gives the result once the config is loaded.
- A driver loads its SDK when a store opens (`await import(...)`, types with `import type`) and
  re-exports it only from `@leyyo/document-{driver}/sdk`; the main entry no longer exports
  `couchbase`, `mongodb`, `firestore`, `dynamodb`, `dynamodbDocument` or `cosmos` (breaking). Code
  of a driver that needs the SDK before any store opened throws
  `leyyo.document.{couchbase,mongodb,firestore,dynamodb}.not-loaded`.
- A first open that fails fails that call: a required store rethrows its error and tries again on
  its next call, an optional one is marked down and reopened in the background, as at bootstrap.
- The forks of the MongoDB and Couchbase configs in other repositories (bucket-mono GridFS,
  search-mono and vector-mono MongoDB and Couchbase, timeseries-mono MongoDB) read
  `DOCUMENT_MONGODB_EAGER` / `DOCUMENT_COUCHBASE_EAGER` through their fallback; their own key wins.
- The migrations and seeds of `@leyyo/document-migrate` that run at start open only the stores they
  have steps for.
- A store attached after `DocumentHost.connect` ran (decided 2026-12-23, record-39, the agent's own
  decision, the same design as `SqlHost` of sql-mono and `RecordStoreHost` of record-mono): the
  host opens what is attached late, instead of the application declaring `before: [DocumentHost]` on
  its hook (which works, and stays allowed). Before, such a store was never registered with
  `connections`, had no health check, was never opened when eager, and its first call failed as
  unavailable. The pool tells the host of every attach through the pool's own watch,
  `documents.$leyyo.watch` (`createAttachWatch` of `@leyyo/core` 2.0.269; since 2026-12-23 it replaces
  the package's own copy of the watch, the host's list of late starts and its "still starting"
  flag, with no change of behaviour; the host watches from the moment it took its
  list until its shutdown hook). The host registers it with `connections` in the attach itself and hands the store its `Connection` (`$leyyo.setConnection`, the only way a store reaches its state),
  so its first call opens it (`ensureOpen`, one shared open) whichever hook uses it first, and
  gives it its health check; reading its config and `connections.start` (the open of an eager one)
  run in the background. `DocumentHost.connectLate`, a hook of `ready` and of `verify` (after every
  ready hook), waits for them and throws the first failure, so a wrong config or an eager required
  one that cannot open fails the start with its own error, never silently. After `verify` nothing
  waits: the failure is logged as an error (`A document store attached after the start failed`) and the call fails with it; the next one
  tries again. The shutdown hook closes everything attached, late ones included, and ends the
  watch: one attached after it is not opened. Not covered: a host that is itself first loaded
  inside a hook (a plain `import()` with no static import of `@leyyo/document` anywhere) has no
  bootstrap hook in that start, so nothing watches. The helper shared by the hosts in
  `@leyyo/core` is still open (record-39 of leyyo/common-mono).
- A store attached while the application runs is warned of (decided 2026-12-23 by proposal, by the
  session that works the todo, not by the user yet; record-39, its first sub-item; the same in the
  three migrate hosts). It still gets no steps by itself, as decided before; what changed is that it
  is no longer silent: the host's `createStartRuns` (`@leyyo/migrate`; from `DocumentMigrateHost.migrate`, not
  in a task) observes the pool's watch (`observe` of `AttachWatch`, `@leyyo/core` 2.0.270:
  told after `DocumentHost` took the store, cannot refuse or break the attach), and once
  `DocumentMigrateHost.finish` ran the last pass, an attach logs the developer warning
  `leyyo.document.migrate.late.source` (`skipped`, `hint`, `fix`), once per name. Not a warning when
  neither `DOCUMENT_MIGRATE_ON_START` nor `DOCUMENT_SEED_ON_START` is on: the check of the history
  alone (`DOCUMENT_MIGRATE_SHOULD_CHECK`, on by default) would make every application that attaches
  at runtime warn, for a step that only warns itself. No counts of pending steps: they need the
  history, so an open store, and the warning opens nothing. `DocumentHost`'s `unwatch()` at shutdown
  ends the observer, so nothing is said after the stop. The floor of `@leyyo/core` in the migrate package is 2.0.270 for it. Test id sql-t461 is of the sql block: one run of ids (sql-t457 …
  sql-t462) was reserved for the tests of this work in every repository.
- A store attached after `DocumentMigrateHost.migrate` ran (decided by proposal 2026-12-23, by the
  session that works the todo, not by the user yet; record-39; the same in `@leyyo/sql-migrate`
  and `@leyyo/search-migrate`). Before, it got no migrations in that start, and when it was
  attached inside a bootstrap hook it still got its seeds (the seed hook runs last and reads
  `documents.list()`), on a store that was never migrated. Now `createStartRuns` of `@leyyo/migrate` (a copy of its own until 2026-12-24) remembers which stores had their pass and
  runs the rest in the next one, migrations always before seeds: `DocumentSeedHost.seed` (end of
  bootstrap) first migrates (or checks) what was attached since, so everything attached inside a
  bootstrap hook is migrated and seeded before the ready stage; `DocumentMigrateHost.finish` (`@OnVerify`) does the same for what a ready hook attached, before
  the application counts as running. A failing step stops the start in each of them, as at
  bootstrap. The host needs no watch: it compares `documents.list()` with what it ran. Chosen over
  refusing a late store by a developer error: attaching inside a hook is an allowed setup since
  `DocumentHost` opens it (above), and a refusal would make importing the migrate package forbid
  it. While the application runs nothing runs by itself: a schema change in a serving process has
  no start to fail and nobody waiting for it, so its failure could only be logged while calls
  already use the store; the application that attaches at runtime calls
  `documentMigrate.migrate(['--<tech>', name])` and `documentMigrate.seed(...)` itself and handles
  the error.
- An optional store that is down at start stops nothing (2026-12-24; `createStartRuns` of
  `@leyyo/migrate` 2.0.32, the floor of the migrate package). Before, its failed run stopped a start
  with `DOCUMENT_MIGRATE_ON_START`, although `.optional()` promises the opposite. The others get
  their steps; its own run on its return (`Connection.onRestore`), migrations before seeds. The
  optional state is read from `connections` under the area name `document`, the one `DocumentHost`
  registers with (document-t347, document-t348).

## 8. Connection scope (sql-22 of leyyo/common-mono, 2026-11-28)

- `connectionScope` of `DocumentOptions` (`DocumentConnectionScope`: `process`, `request`) follows
  `@leyyo/sql` (its `docs/design.md` section 5; `docs/edge.md` E9 of leyyo/common-mono): it
  reserves the shape of a client per request for edge runtimes before 1.0. `process` is what every
  driver does today; a driver lists the scopes it runs in `connectionScopes` (a getter, as it is
  asked while the store is built), and a scope it does not run is `leyyo.document.unsupported-scope`
  at attach (options) or when the options of a config are read at start, never ignored. A store
  of the `request` scope never opens at start, whatever the driver's default: `eager: true`,
  `DOCUMENT_{DRIVER}_EAGER` or `DOCUMENT_EAGER=true` with it is `leyyo.document.eager-request`. No driver
  config reads it: it follows the runtime, not the deployment.
- Every driver runs `process` only, the memory store included. DynamoDB and Cosmos DB talk HTTP and
  are the candidates for `request`; they list it once the base opens and closes a client per
  request (after the answer of core, common-212). The scope does not change when a store opens
  (section 7).

## 9. CouchDB (document-2 of leyyo/common-mono, 2026-12-16)

Built at the user's request and run against CouchDB 3.5 (`ly-couchdb`, one node).

- **Client: `nano` (chosen), not `@leyyo/http`.** `nano` is Apache's own client, has no
  dependencies and sends through Node's `fetch`; the driver calls only its `request` (relax), so it
  uses nothing of `nano` but the HTTP plumbing and the error shape (`statusCode`, `error`,
  `reason`). `@leyyo/http` would make every application attach an HTTP client provider (axios)
  and five more peers for one driver, and its errors and time limits are those of a remote
  service, not of a store. `nano` is loaded in the first open (`await import('nano')`, Node keeps
  it), re-exported only from `/sdk`; `mapError` needs no loaded client. A socket failure comes
  from `nano` as a plain error whose message starts with "error happened in your connection", which
  `mapError` reads as `DocumentUnavailableError`.
- **Layout.** One database per store (`database`), like Cosmos DB's one container: CouchDB has no
  collections, and a database per collection would need its name rules (lowercase) for collection
  names and a database per index. A document is `{ _id: "{collection}:{key}", _rev, c, k, v }`;
  the id never starts with `_`, so no key needs mapping (D7), and the body under `v` keeps
  CouchDB's refusal of top-level `_` fields away from callers. `ensureCollection` makes the
  database and the Mango index on `c`; `ensureIndex` a Mango index on `c` and its paths, named
  `leyyo_{collection}_{name}`, without its `where` (CouchDB uses a partial index only when a query
  names it with `use_index`) and nothing for a list index (section 5).
- **CAS.** `_rev`. A write under a CAS sends that `_rev`; a 409 re-reads the document to tell
  `DocumentChangedError` from `DocumentMissingError`. Writes without one read the `_rev` and retry
  on 409 (10 times, 50 for a counter).
- **Mango.** Seen on the server: `$in` and `$nin` match a list that holds a value as if it were the
  value, `$nin` with `null` fails with 500 `function_clause` when an index serves the query, and
  `$elemMatch` with `$in` steps into a list inside the list. So `eq`, `in` and their `not-` use
  `$eq` and `$ne` (whole values; `in` leaves lists out with `$type`), `intersects` is an `$or` of
  `$all` of one value, and every `not-` that must not match a missing field or another type checks
  its `$type` and wraps the rest in `$not`. String ranges are left to the base (Mango compares
  strings by ICU collation, the base by code unit), and so are `matches` (patterns of the base are
  not Erlang's regular expressions), object `exists` and an `any` with `undefined`.
- **Sorts, counts and groups.** `canOrder` is true only without an `orderBy`: Mango sorts strings
  by ICU collation, drops the documents that lack the sort path and needs an index per sort.
  Counting pages through the ids of the matching documents (no scan limit, as DynamoDB counts);
  groups run on the scan path. Mango indexes update when read, so queries see every write.
- **Time limits.** `requestTimeoutMs` (60 s, `0` none) aborts one request through its signal; an
  aborted write is ambiguous (`isAmbiguous: true`), as in the other drivers.
- **Left out.** Views and map/reduce (counts and groups through design documents), the changes
  feed, attachments and partitioned databases: nothing of the base asks for them yet.

## 10. DynamoDB through indexes (document-5 of leyyo/common-mono, 2026-12-23)

`ensureIndex` of the DynamoDB driver creates a global secondary index, and a query with an
equality on its partition key is a `Query` on it instead of a scan.

- **Keys are copies.** A key of an index is a top-level `S`, `N` or `B` attribute; a document's
  body is the map `v`. Each indexed path has a copy, the attribute `ix.{path}`, written with every
  put of the item (`_item`), in transactions too. The copy is always a text (`dynamoIndexKey`):
  `s:` + the text cut to 250 code points, `n:` + the bits of the double made sortable (sign bit
  flipped; all bits for a negative), `b:0` / `b:1`. So an index needs no type from its caller
  (`DocumentIndex` has none), one index serves a path of mixed types, and DynamoDB never refuses a
  write for a key of the wrong type or an empty text. A path without a scalar has no copy: the
  item is absent from the index.
- **The key conditions only narrow.** Cutting and encoding keep the order inside a type, so
  `= copy`, `BETWEEN` (bounds inclusive, a missing side being the end of the type's prefix) and
  `begins_with` find at least the documents of the condition on the body. Every condition stays in
  the `FilterExpression` on `v`, which decides: a `Query` answers what the scan answers, including
  for texts that share their first 250 code points and for `gt` / `lt` (the filter drops the
  bound). Only an equality on the partition key uses an index, and it never matches a document
  that lacks the field, so the missing items cost nothing.
- **The rule of choice** (`dynamoIndexPlanner`): fitting indexes are scored 2 (equality on the
  sort key), 1 (a range or a prefix on it), 0 (partition key alone); the highest wins, the name
  ascending breaks a tie. The conditions looked at are the top-level ones only.
- **Consistency.** DynamoDB refuses `ConsistentRead` on a global secondary index. The contract
  says `isConsistent` reads its own writes, so such a read keeps the table path (a consistent
  scan); it is not refused.
- **Order.** Not taken from the index: the sort key orders copies (numbers before texts, texts by
  code point, documents without the field absent), which is not the order of `documentMatcher`.
  A sorted query reads through the index (`scan`) and the base sorts.
- **Paging.** No `Limit` is sent on either path: DynamoDB cuts a page (by `Limit` and by 1 MB)
  before the filter, so the driver reads pages until the window is full or `LastEvaluatedKey` is
  gone. The other drivers hand the window to their store together with the whole filter (MongoDB,
  Couchbase, Cosmos DB, Firestore, CouchDB's `_find`), so none shares that trap.
- **Three steps, and readiness.** Created (`UpdateTable`; billing mode of the table; projection
  `ALL`), active (polled with `DescribeTable`, 100 ms doubling to 5 s, at most `indexWaitMs`),
  filled (a consistent scan; each item whose copies differ is updated under its CAS, which stays).
  Then the index's name goes into the `ready` set of a marker item of the table. Readers use an
  index only when it is `ACTIVE` and ready; without the marker an index that DynamoDB reports
  active while the older documents still lack their copies would hide them. Table tags would have
  carried the mark, but DynamoDB Local has no tagging; the marker's key is 256 bytes, longer than
  any document key (250), and scans filter it out (`pk <> marker`).
- **One at a time.** DynamoDB creates one global secondary index of a table at a time. Calls of
  one process for a table are created in a queue, each held until its index is `ACTIVE` (since
  2026-12-24; before, until it was filled); `ResourceInUseException` and `LimitExceededException` of
  `UpdateTable` (another process, or the table updating) are waited out by the same loop.
- **What a store knows.** `DescribeTable` (and the marker when the table has indexes of the
  driver) on the first use of a table, kept for `indexRefreshMs` (60 s). Every write needs it, to
  know the paths to copy. A writer that has not yet seen a new index writes no copies for it; the
  next point closes that window.
- **The stale writer (document-292, 2026-12-23; the choice is the agent's).** A process that read
  a table's indexes before another one created an index writes without the copies (a `Put`
  replaces the item, so it also drops copies that were there; a counter step leaves an old one)
  until its state is `indexRefreshMs` old. A fill that ran before such a write would leave its
  document out of an index that readers trust. Weighed:
  - _A version stamp in the marker item that writers check._ A write can only be conditional on
    another item inside `TransactWriteItems`: every write becomes a transaction of two items
    (twice the write units, 100 items shared with the caller's transaction, conflicts between
    all writers of a table on one item). Reading the marker before each write instead costs a
    read per write and still leaves the gap between the read and the write. Refused: a cost on
    every write, for something that happens once per index.
  - _Fill twice, once at `ACTIVE` and once a refresh later._ The first fill adds nothing the
    second does not do, and doubles the reads of a large table.
  - _Chosen: settle, then fill once._ The creator remembers when it first saw the index (after
    its `UpdateTable`, or the first `DescribeTable` that shows it; the monotonic clock of its own
    process, so no clock of another machine is compared) and fills only `settleMs` later:
    `indexRefreshMs`, after which no writer holds a state read before the index existed, plus an
    allowance for a write built on such a state to land (`indexRefreshMs` again, at least 100 ms,
    at most `DOCUMENT_DYNAMODB_MAX_INDEX_WRITE_GRACE_MS`, 5 s). The state cache is on the
    monotonic clock too, so a wall clock set back cannot keep a state alive. Writers pay one
    clock read per write: after its answer, a write whose state is older than `settleMs` reads
    the indexes again and, when the paths changed, writes the copies of its items under their
    CAS (`catchUp`; puts, transactions, counter steps).
  - **What it guarantees.** When the marker names an index, every document written by a process
    that keeps `indexRefreshMs` and gets an answer to its write is in it: written before the
    fill began (the fill reaches it), or by a writer that knew the index, or caught up by its
    own writer. Readers never see the index before that.
  - **What it costs.** `ensureIndex` of a new index takes at least `settleMs` (65 s by default),
    counted from its creation, so it overlaps the minutes DynamoDB needs to build an index of a
    large table; an empty table waits the full minute, once for the indexes asked at once (see "Settling side
    by side"). A resumed call in another
    process starts its own `settleMs`. `indexWaitMs` limits only the wait for `ACTIVE`.
  - **What it does not cover.** Processes with a longer `indexRefreshMs` than the creator's (a
    rule of the README, not checked: the processes do not know each other); a writer that dies
    between its late write and its catch-up, or whose write DynamoDB applied after the caller
    gave up (a timeout). `fillIndexes()` repairs those.
- **Settling side by side (common-2070, 2026-12-24; decided by proposal (2026-12-24)).** Until
  then the queue of a table held an index through its settle time and its fill, so four indexes on
  empty tables took 260 s. Now:
  - _Created in turn, settled together._ DynamoDB takes no second index while one is allocated or
    backfilled ("You cannot add or delete other indexes on the table",
    <https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/GSI.OnlineOps.html>), so the
    queue stays until `ACTIVE`. The settle time runs outside it, per index, from the moment that
    index was first seen: what the wait guarantees is unchanged.
  - _One fill takes what has settled when it begins._ At most one fill of `ensureIndex` runs per
    table and process. An index that settles during a scan is not marked by it (the scan may have
    passed a document written without the copy before the index settled); it waits for the next
    one, with every other that settled meanwhile. The marker gets all names of a fill in one write.
  - _A fill waits while this process creates an index of the table._ It then takes more indexes in
    one scan of a large table, and the last index of a list is ready no later; the earlier ones
    are, and that is the price. It also keeps the fill's writes away from DynamoDB Local's
    defect: Local answers the writes of a table with `InternalFailure` while it creates an index
    of it (measured: about 0.3 to 0.7 s per index), where DynamoDB keeps the table available.
  - _A fill reads the indexes again as writers do_ (every `indexRefreshMs`). It kept the paths of
    its beginning before, and took the copies of an index made meanwhile away as stale: harmless
    only when that index was filled later, not when another process had filled it already.
  - _A new, empty table settles too._ Skipping it was weighed and refused. Emptiness says nothing
    about the next minute: a store keeps "this table has no indexes" for `indexRefreshMs` also for a
    table that does not exist yet, so a process that looked before the creation writes without
    copies into the new table (document-t341 does), after a fill that found nothing; that document
    would be missing from every query on the index. It holds also for a table made by this very run:
    several pods start at once, and an older version may run beside them. Declaring the indexes in
    `CreateTable` and not keeping the answer for a missing table would shorten the wait to the
    allowance of a write under way (5 s), not remove it.
  - _Declared with the table (2026-12-24, by proposal)._ `ensureCollection(indexes)` puts them into
    `CreateTable` (at most 20), because on AWS each index added to an existing table is built on its
    own, one after the other, and those of a new table come with it. They still settle and are
    marked by `ensureIndex`, for the reasons above; what is saved is the building in turn. The other
    stores ignore the list; an index that would be refused is refused before the table is made
    (document-t352).
  - _An index deleted by hand_ stays named in the marker. `ensureIndex` takes the name out before it
    makes the index again, else queries used it before its fill (document-t353). One made again by
    hand is not seen: run `fillIndexes()`.
  - _Failure._ An index that fails (another key, a timeout) does not stop the others. A fill that
    fails, fails every index it was for; those that wait for the next one go on. A process that
    ends between the creation and the fill leaves an index that is `ACTIVE` and not in the marker:
    no query uses it, writers copy its path, and the next `ensureIndex`, of any process, settles,
    fills and marks it (document-t341).
- **The fill (document-292).** A parallel scan (`Segment` / `TotalSegments`, consistent) with
  `indexFillSegmentCount` segments at once (8; 1 to 64, else
  `leyyo.document.dynamodb.invalid-fill-segments`), each sequential, so at most that many
  requests are under way. An item whose copies are right is not written; one that differs gets a
  single `UpdateItem` under `cas = :cas` and is read again when it changed, as before. Batching
  the updates was refused: `BatchWriteItem` has no conditions (it would lose the compare-and-set)
  and `TransactWriteItems` costs twice the write units and fails all its items on one conflict.
  The first failing segment stops the others at their next item; the index stays unready and the
  next call fills again (items already right cost a read only). `indexWaitMs: 0` waits for
  `ACTIVE` without a limit, as `0` does for the other timers of the settings.
- **Left out.** Native order and groups; `in` as several queries; the multi-attribute keys of
  global secondary indexes (a third and fourth field); a partial index's conditions (a sparse
  index); deleting an index; `Query` on the table's own key (conditions are on the body, never on
  the document key; `get` and `getMany` read by key).

## 11. A total order for pages, also of groups (record-60 of leyyo/common-mono, 2026-12-23)

Decided by proposal, by the session that works the todo, not by the user yet.

- **The rule.** A window (`limit`, `offset`) is only as stable as its order is total. `find`
  already ended every order with the key (MongoDB `_id`, Couchbase `META(d).id`, Cosmos DB
  `c.id`, the base's sort of a scan). Two gaps were left.
- **Groups.** An `aggregate` with an `orderBy`, a `limit` or an `offset` ends its order with the
  `groupBy` paths the order does not name, ascending (`documentMatcher.hasGroupOrder`, one rule
  for the base and the drivers). The group keys together name a group, so the order is total.
  - Couchbase: SQL++ `ORDER BY` promises nothing among rows that are equal in it, and the groups
    of a hash aggregate come in any order; the aliases `g{i}` are appended. On Couchbase 8 the
    old statement repeated a group and lost another over four pages of one group each
    (document-t319).
  - MongoDB: `$sort` is not stable ("if the sort fields have duplicate values, the order of those
    documents may differ between executions", the fix it names is a unique field at the end);
    `_id.g{i}` is appended, which is unique after `$group`. Same failure on MongoDB (document-t319).
  - The base (`documentMatcher.group`, used by the memory store and by every scan: Cosmos DB,
    CouchDB, DynamoDB, and Firestore except its one whole-collection group) sorted stably over the
    order in which the scan gave the first document of each group, which no store promises; it
    appends the keys too. The Cosmos DB driver never groups natively (`canGroup` is false: the
    store "has no HAVING and sorts no groups", as its code says), so it has no statement of its
    own to change.
  - Not only for a window: an order alone gets the keys as well, as `find` always gets the key.
    An aggregate with none of the three stays unsorted. The cost is one more sort key over
    groups that are already sorted, never an index.
- **Firestore.** The Standard edition appends to every order the fields of the inequality filters
  it does not name and then `__name__`, in the direction of the last order field; the Enterprise
  edition promises no order beyond the one written. The driver now writes that order out itself
  (`readQuery`), in the same direction, so today's results do not change: a descending order has
  its ties in descending id order, unlike the ascending key of the other stores and of the
  base's scan path (until 2026-12-24: section 13 gave every store this direction). Ascending after a descending field was refused: it would need a composite
  index (`field DESC, __name__ ASC`) for a query that single-field indexes serve today.
  - Only `__name__` after the order, as first written, hung the emulator on a query with an
    inequality filter on a field outside the order (the SDK retried a refused query): the
    inequality fields have to come before it, as in the implicit order.
  - Index: the written order equals the implicit one, so Firestore asks for no index it did not
    ask for before. Checked for the results on the emulator (`ly-firestore-emulator`, same pages
    with and without the written order, ties and two inequality fields); the emulator asks for
    no composite index at all, so the index statement rests on Firestore's documentation, not on
    a run against a real database, and no Enterprise database was at hand.
  - Left: a native `find` with a window and no `orderBy` is sent without an order (the Standard
    edition answers in `__name__` order, the Enterprise edition in none it promises).

## 12. Keyset pages: `after` (record-60 of leyyo/common-mono, 2026-12-23)

Decided by proposal, by the session that works the todo, not by the user yet.

- **The contract.** `DocumentQuery.after` is `{ values, key }`: the values of a document at the
  `orderBy` paths (`undefined` for a missing field) and its key; `documentMatcher.position` makes
  it. A find with it gives the documents strictly after that place in the total order of
  section 11, as the store really writes it: the order fields in their directions, then the key
  ascending, on Firestore's native path the document id in the direction of the last field
  (since 2026-12-24 the key in the direction of the last field everywhere, section 13; the
  comparisons of the key below turn with it). Only
  with an `orderBy`; with an `offset`, without an order, or with a place that is not one of the
  order it is the developer error `leyyo.document.invalid-after` (`queryCheck.query`). It is the
  contract `@leyyo/record` got the same day (`StoreAfter`), so its document-backed stores hand
  the place through.
- **Never refused; three ways to answer** (`DocumentCollection.find`).
  1. The store sorts the query and says the place itself: `canSeek(query)` of the driver, false
     when left out, asked per query so a driver can say no for one place.
  2. The base sorts a scan (the query has conditions or an order the store does not run): the
     place is compared in the base's own order (`documentMatcher.comparePlace`, then the key by
     UTF-16 code unit, as that sort) before the window. The scan is narrowed: a place whose first
     value is a number or a string adds "this field from the value on, or any other type" to the
     conditions, which the driver's `splitWhere` takes natively where it can (DynamoDB does,
     CouchDB leaves the `or` to the base).
  3. The store sorts the query but cannot say the place: one shared fallback, `_readAfter`, the
     one `@leyyo/record` had for all document stores. It reads in the order of the query from the
     first order value of the place on (the same narrowing, only while the store still answers
     the whole query), `limit + 100` documents, four times more while the page is not full, and
     keeps what comes behind the document of the place where it is still in the read, else what
     compares after the place by the order values as the store sorts them (`orderValue`: MongoDB
     reads a missing field as `null`) and then by the keys (`compareKeys`: code points; Firestore
     the escaped ids in the direction of the last field). Cost: the documents that share the
     place's first order value and come before it are read on every page.
- **Per driver.**
  - MongoDB, native: `{ $and: [conditions, range, ladder] }`. The ladder is
    `$or: [beyond(a), { a at place, beyond(b) }, ..., { all at place, _id: { $gt: key } }]` in
    BSON order. Missing and `null` are one place there (the sort treats them alike), written as
    `{ a: null }` ("at it") and `{ a: { $ne: null } }` (after it, ascending); descending, nothing
    is after it but its ties. `$gt` and `$lt` match only inside the type of their value, so the
    types that sort after (ascending) or before (descending, with `{ a: null }`) are added by
    `$type`, in the order number, string, object, list, boolean. The range: with the ladder
    alone MongoDB 8 read the index that serves the sort from its start (bounds `[MinKey, MaxKey]`,
    1300 keys for a page of 100 at the 1200th document, as an offset does) or, when the index did
    not give the order, the three ranges of the `$or` and a blocking sort of everything after the
    place. `{ a: { $not: { $lt: v }, $ne: null } }` (ascending; `{ a: { $not: { $gt: v } } }`
    descending) holds every document of the ladder and is the one comparison not kept inside a
    type, so the same index is scanned from the place's first order value: bounds
    `[18, MaxKey]`, 127 keys for the same page (201 descending, 100 of them
    ties read before the place). So the ties before the place are read in the index, not skipped; the `$or`
    alone would skip them but lose the order. A place with a list or an object is the fallback:
    MongoDB sorts a list by an element and compares it whole, so no filter says "after it".
    Known limit: a document with a list in an order field among documents with other values
    there may be placed by the ladder differently than by the sort.
  - Couchbase, native for every place: `(a > $v) OR (a = $v AND b < $w) OR (... AND META(d).id >
$key)`. SQL++ compares values of different types in the collation order of `ORDER BY` (checked
    on Couchbase 8: `1 < "a"`, `"a" < [1]`, `[1] < {"a":1}`, `TRUE < 1` are all true, lists and
    objects compare whole), so one operator follows the sort for every valued value. MISSING and
    NULL compare as neither and are the first two places: `IS MISSING` / `IS NULL` for "at it",
    `IS NOT MISSING` / `IS VALUED` after it ascending, `x < $v OR x IS NOT VALUED` descending.
    With an index `(t, g, META().id)` the page is one `IndexScan3` with the spans `g > $v` and
    `g = $v, id > $key`, the order and the limit pushed into the index, no `Order` operator, 100
    index entries for a page of 100; `(t, g DESC, META().id)` does the same for the descending
    order. With `(t, g)` alone the scan still starts at the place but an `Order` sorts
    everything after it (1325 entries for the same page).
  - Firestore, native where it sorts the query itself (every order path has a native
    condition): `startAfter(...values, ref)` on the order `readQuery` writes, so the id is
    compared in the direction of the last field with no code for it. A missing value has no
    cursor value: ascending it is `startAt(...values before it, null)` (everything at the place
    so far comes after a missing field), descending `startAfter(...values before it)`, or no
    document when it is the first term. The fields the driver adds for inequality filters
    (section 11) sit between the order values and the id, and the place does not hold them: such
    a query is the fallback. Known limit there: when the document of the place is gone and
    others share its order values, they are placed by their ids alone, not by the added field;
    naming the field in the `orderBy` avoids it. Other orders run on the scan path.
  - Cosmos DB, native where it sorts the query itself (one path with a condition): the same
    comparison over the path and `c.k`, the types written out (`IS_NULL`, `IS_BOOL`,
    `IS_NUMBER`, `IS_STRING`, `IS_ARRAY`, `IS_OBJECT`, `NOT IS_DEFINED`), since it compares values
    of different types as undefined. A place with a list or an object is the fallback. Checked
    as text only (document-t329): the emulator is too heavy for the Docker host and no account
    was at hand, so neither the results nor the use of the composite index are seen.
  - DynamoDB: the scan path. The driver sorts nothing in the table (`canOrder` is false for
    every order), and `ExclusiveStartKey` is a place in the key order of one `Query` or `Scan`,
    not in an `orderBy`; it would fit only an order that is the range key of the index a query
    runs on, which the driver does not plan as an order today. The narrowing goes into the
    filter expression: fewer items returned, the same items read.
  - CouchDB: the scan path, as every `orderBy` (section 9). A Mango `bookmark` is a place in one
    result set of one selector and sort, not in an order of values. A selector ladder would
    need Mango's own sort, which the driver does not use (ICU collation, documents without the
    field left out, an index per sort).
  - The memory store compares the place before the window (`canSeek` is true); its narrow form
    goes through the scan path.
- **Refused: a capability in `DocumentCapabilities`.** A caller never has to check before it
  uses `after`, since every store answers it; the cost per store is in the READMEs.
- **Left.** The Cosmos DB statement against a server. A range for the ties on MongoDB (a bound
  on `_id` inside the first order value needs the `$or`, which loses the index order). The base
  sorts keys by UTF-16 code unit on the scan path and compares them by code point in the
  fallback, as the stores do; they differ only for keys with characters outside the BMP next to
  ones in U+E000..U+FFFF.

## 13. The key runs with the order (record-60 of leyyo/common-mono, 2026-12-24)

Decided by proposal (2026-12-24), by the session that works the todo, not by the user yet.

- **The rule.** The key ends the order of a `find` in the direction of its last `orderBy` term,
  ascending without one: `documentMatcher.keyDirection`, the one place that says it, and
  `documentMatcher.compareKeys` for the stores that sort in JavaScript. It is Firestore's own
  rule (section 11) and the one `@leyyo/record` took for its SQL stores and its memory store the
  day before (`storeMatcher.keyDirection`), so the stores on this layer and the others agree.
- **Why.** `paths DESC, key ASC` is an order of mixed directions: no index of `(paths, key)` gives
  it forward or backward, so a descending page sorted everything that matched. With the key in
  the direction of the last term a descending order is the ascending one reversed, document for
  document, and the same index read backward is the order. Weighed: a second, descending index
  per order (twice the writes); leave it (a descending page never served by an index). Of
  several terms the last one decides; terms in mixed directions are in no single index anyway.
- **What changed.** Which of two documents with equal order values comes first in an order
  whose last term is descending: the greater key now, the smaller before. Ascending orders,
  orders without ties and Firestore's native path are as they were. No option and no
  deprecation: the old tie order was never a promise a caller could build on other than "total".
- **Where.**
  - The base: the sort of a scan and its place comparison (`DocumentCollection.find`, so CouchDB,
    DynamoDB, the scan path of Firestore and Cosmos DB), the default `compareKeys` of the
    fallback `_readAfter`, and the memory store's sort and place.
  - MongoDB: the sort ends with `_id: -1` after a descending last term, and the last branch of
    the keyset ladder is `_id: { $lt: key }` (`MongoFilter.after`).
  - Couchbase: `ORDER BY ..., META(d).id DESC` and `META(d).id < $key` (`CouchbaseSql.after`).
  - Cosmos DB: `ORDER BY ..., c.k DESC`, `c.k < @key`, and the composite index the error
    names ends with `/k` in the direction of the last path. Cosmos DB serves a composite index in
    its order and in the exact reverse, so `(path ASC, k ASC)` now serves both directions; a
    container that has `(path DESC, k ASC)` for the old descending sort gets
    `leyyo.document.cosmos.missing-composite-index` for it until the index is replaced.
  - Firestore: nothing in the native path (it had the rule); its fallback `compareKeys` reads
    `keyDirection` now, and its scan path (the base) no longer differs from its native path.
  - Groups (`aggregate`) are not touched: the group keys still end an order ascending
    (`hasGroupOrder`), since no index serves an order of groups.
- **Plans.**
  - MongoDB 8 (`ly-mongo`, 2026-12-24; 4 000 documents, 400 matching `t = 'a'`, order `g DESC`,
    `limit 20`, `skip 40`), index `{ t: 1, g: 1, _id: 1 }`, before → after:
    `FETCH > SKIP > SORT > IXSCAN forward`, 400 keys → `LIMIT > FETCH > SKIP > IXSCAN backward`,
    60 keys, no `SORT`. A keyset page from a place inside the ties: `FETCH > SORT > OR > 3 ×
IXSCAN forward`, 300 keys → `LIMIT > FETCH > SORT_MERGE > 3 × IXSCAN backward`, 21 keys
    (`SORT_MERGE` merges sorted index scans; it is no blocking sort). Ascending: unchanged,
    `IXSCAN forward`, 60 keys. document-t334 asserts the plan of the commands the driver sends.
  - MongoDB, an index without `_id` (`{ t: 1, g: 1 }`, what `ensureIndex` made until this day):
    `SORT` over the 400 matching in both directions; its entries are in no `_id` order among equal
    values. `ensureIndex` adds `_id` since; see "`ensureIndex` ends an index with the key" below.
  - DynamoDB: no plan to show. The driver orders nothing in the table (`canOrder` is false,
    section 10 "Order": the sort key orders encoded copies, not in the order of
    `documentMatcher`), so no `Query` carries the order and `ScanIndexForward` is never set; the
    rule is the base's sort there. Seen on DynamoDB Local with the shared suite.
  - Firestore: the native order was already written in one direction (`g DESC, __name__ DESC`),
    which single-field indexes and one composite index serve; the emulator accepts it, as it
    accepts every query (it asks for no index at all), so the index statement rests on
    Firestore's documentation.
  - Couchbase (`ly-couchbase`, 8.0.3): an index is read in its own direction only, never backward
    for an `ORDER BY` (an earlier text of this section expected it to be). `(t, g, META().id)`
    serves `g ASC, META(d).id ASC`; `g DESC, META(d).id DESC` is served by
    `(t, g DESC, META().id DESC)` and sorts on the first one. Plans below.
  - Cosmos DB and CouchDB were not run for this change (heavy or not asked). Cosmos DB: the
    statement is the same code with the direction turned, checked as text (document-t125,
    document-t329). CouchDB sorts on the scan path of the base, which the narrow memory store runs.
- **Tests.** The shared suite, on the memory store, the narrow memory store (the scan path),
  MongoDB, the Firestore emulator and DynamoDB Local: document-t330 (descending is ascending
  reversed; pages by offset and by `after` equal the whole read in both directions, ties cut by
  every page border; a place whose document is gone) and document-t331 (mixed directions: the
  last term decides); document-t320 is strict now (one tie order for every store).
  document-t332 the rule itself, document-t333 MongoDB's ladder, document-t334 MongoDB's plan,
  document-t335 Couchbase's statement.
- **Not covered.** The default `compareKeys` of `_readAfter` (a store that sorts but cannot
  seek, the document of the place gone, a descending last term) has no test of its own: MongoDB
  reaches that path only with a list or an object in the place.

### `ensureIndex` ends an index with the key (2026-12-24)

Decided by proposal (2026-12-24), by the session that works the todo, not by the user yet. To
reverse it, let `DocumentCollection.canEndWithKey` answer `false`; indexes made meanwhile stay
correct, but MongoDB then refuses the shorter keys under their names until they are dropped.

`ensureIndex` of MongoDB and Couchbase ends a declared, ordinary index with the key (`_id`,
`META().id`), ascending. `canEndWithKey` of the base says which index is ordinary, and
`warnIndexWithoutKey` holds the one warning both drivers give.

1. **Which indexes.** `ensureIndex` declares four kinds: a plain index, a partial one (`where`), a
   unique one (`unique`, MongoDB only) and a list one (`isList`), always ascending. It declares no
   TTL, text, geo, hashed, vector or wildcard index; those are made with the native client, which
   this does not touch. Plain and partial ones get the key. A unique one does not (every document
   would be unique), nor a list one (its entries are elements, which give no order of documents),
   nor, on MongoDB, one whose fields have `_id`. On Couchbase no path can name `META().id`.
2. **An index that exists.** Nothing is dropped, and a start does not fail because of this change.
   - MongoDB answers another key under the same name with IndexKeySpecsConflict (86) and the same
     keys under another name with IndexOptionsConflict (85). On either, the driver asks for the
     declared fields alone, which is the call it made before: the old index is accepted by the
     server itself, options included, and warned about; one of other fields or conditions fails
     with the server's error as before.
   - An index made by hand with the fields and `_id` under another name (the README advised it for
     a day) gives 85: the declared index is made without `_id`, as before, and the warning names
     the other one (`other`).
   - Couchbase's `IF NOT EXISTS` keeps the old index silently, so the driver reads `index_key` of
     `system:indexes` after the statement (one more query per call) and warns when the keys are the
     declared fields alone. Other fields stay silent, as before.
   - The warning is `leyyo.document.keyless.index`, once per process and index, with the
     collection, the index and the fix (drop it in a maintenance window, call `ensureIndex` again).
     This repository has no drift or schema command to show it in: `@leyyo/document-migrate` runs
     steps, and a step that is done does not run again, so an index made by a migration gives no
     warning until some code calls `ensureIndex`.
   - While versions are mixed (a rolling deploy, a rollback), an older version that calls
     `ensureIndex` on MongoDB is refused (86) on an index the new one made. Run it from a command.
3. **Limits.** MongoDB takes 32 fields in an index (`32 + _id` is error 13103), so one of 32 stays
   as declared. A partial index takes `_id`, and so does an index with one array field (a plain
   index over a list is multikey); two array fields were refused before too. Couchbase took 33
   fields and the id, and takes the id in a partial and in an array index (where it is not added).
4. **The price.** The key's bytes once per entry, and nothing at read: on MongoDB 4 000 entries with
   keys of 6 characters are 81 920 bytes instead of 45 056.

**Siblings.** Cosmos DB: `ensureIndex` makes nothing, and the composite index its error names ends
with `/k`. Firestore: `__name__` ends every index by itself. DynamoDB: the driver never takes an
order from an index. CouchDB: `ensureIndex` makes a Mango index, but every `orderBy` sorts on the
scan path of the base (`canOrder` is false), so the key would bring nothing.

**Plans** (2026-12-24; 4 000 documents, 400 matching, 20 per page, `skip 40` or a place inside the
ties; the index of `ensureIndex` before → after; keys read, or entries the scan gave):

| Store     | Page               | Before       | After                                   |
| --------- | ------------------ | ------------ | --------------------------------------- |
| MongoDB   | ascending, offset  | `SORT`, 400  | `IXSCAN forward`, no `SORT`, 60         |
| MongoDB   | ascending, keyset  | `SORT`, 362  | `IXSCAN forward`, no `SORT`, 31         |
| MongoDB   | descending, offset | `SORT`, 400  | `IXSCAN backward`, no `SORT`, 60        |
| MongoDB   | descending, keyset | `SORT`, 362  | `IXSCAN backward`, no `SORT`, 31        |
| Couchbase | ascending, offset  | `Order`, 245 | index order, no `Order`, 20             |
| Couchbase | ascending, keyset  | `Order`, 360 | index order, no `Order`, 20             |
| Couchbase | descending, offset | `Order`, 400 | `Order`, 400 (20 on a descending index) |
| Couchbase | descending, keyset | `Order`, 360 | `Order`, 350 (20 on a descending index) |

**A direction** (2026-12-24, by proposal). `DocumentIndex.isDescending` makes every key of the index
`DESC` on Couchbase, the id too, so a list from the newest on is read from it: `Order`, 400 entries
-> no `Order`, 20. Every key, not the last one alone: an equality on a leading field uses it in
either direction, and an order of several descending fields is served too. No direction per field:
an order of mixed directions is one more option of one database and rare. MongoDB reads an index
backward and the others take no order from one, so they make the same index with it. It is refused
with `isList`. An index that exists under the name is kept (`IF NOT EXISTS`), so a descending index
gets its own name. Tests: document-t350, document-t351 (`ly-couchbase`).

**Tests.** document-t336 (which indexes get `_id`), document-t337 (the older index on MongoDB),
document-t338 (Couchbase's statements), document-t339 (Couchbase's index, the older one and the
ascending plan); document-t334 runs on the index `ensureIndex` makes.

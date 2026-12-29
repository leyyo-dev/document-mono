# Use cases

The reasons behind the features of leyyo/document-mono, written down so the examples, the tutorials
and the getting-started guide (Phase 6 of `todo.md` in leyyo/common-mono) can tell the story behind
each API. One section per feature: the situation a team meets, what a NestJS team does about it
today, what Leyyo offers, and what it brings. The design is in `design.md`.

## Five document stores behind one API (2026-11-07)

**Situation.** One product runs on Couchbase, a customer insists on MongoDB, the cloud team prefers
Firestore, DynamoDB or Cosmos DB. Each SDK has its own read, write, CAS, query and transaction
model, so code written for one is rewritten for the next.

**In NestJS.** `@nestjs/mongoose` is the only official module, and it wraps Mongoose, which runs on
MongoDB only. Couchbase, Firestore, DynamoDB and Cosmos DB are used through their SDKs in custom
providers, each with its own model.

**What Leyyo offers.** `@leyyo/document` gives every store the same collections: `get`,
`getMany`, `insert`, `replace`, `patch` and `remove` with a CAS, `increment`, `find`, `count` and
`aggregate` over one query AST, `ensureIndex` and `transaction`. Drivers exist for Couchbase,
MongoDB, Firestore, DynamoDB and Cosmos DB.

```ts
DocumentCouchbase.create().configure(DOCUMENT_COUCHBASE_CONFIG).attach(); // DOCUMENT_COUCHBASE_*, opens on first use

const orders = documents.get().collection('orders');
const found = await orders.get('o-1');
await orders.replace('o-1', { ...found?.value, status: 'paid' }, { cas: found?.cas });
const late = await orders.find({
  where: [{ path: 'status', op: 'eq', values: ['open'] }],
  orderBy: [{ path: 'createdAt', direction: 'asc' }],
  limit: 20,
});
```

**What it brings.**

- Code written once runs on five stores; switching is a setup line.
- The operators are those of the list endpoints (`pag`), so a filter from a front end maps to a
  query without translation.
- Optimistic writes everywhere: a changed document is `DocumentChangedError`, whatever the store
  calls its CAS (`_etag`, a version attribute, an update time).
- `connectionScope` (`process`, `request`) is in the options already, so a driver that opens a
  client per request on an edge runtime comes later without changing the API. `request` is only
  reserved today: every driver runs `process` only and refuses it
  (`leyyo.document.unsupported-scope`).

**document-u7**

**document-d216** document-t214 — `connectionScope: 'request'` on a driver that runs `process` only:
refused at attach, never ignored.

**document-e217** document-t215 — A driver that lists `request` in its `connectionScopes` runs per
request.

**document-d218** document-t215 — `eager` with `connectionScope: 'request'`: refused
(`leyyo.document.eager-request`), the option at attach, or `DOCUMENT_EAGER=true` at start; never
ignored.

## One query AST, run natively, the rest over a bounded scan (2026-11-07)

**Situation.** Firestore cannot do `ends`, `contains` or most sorts; DynamoDB cannot sort or group
outside one partition. A caller passing the filters of a list endpoint cannot know which ones the
store supports.

**In NestJS.** The team learns the limits of each store and writes the missing parts in code,
often by reading whole collections into memory without a limit.

**What Leyyo offers.** Each driver says which conditions, orders and groups its store runs; the
base runs the rest over a scan with one evaluator (`documentMatcher`) that has the same semantics
as the stores. A scan reads at most `scanLimit` documents (10 000 by default; `0` refuses every
scan) and then fails with `DocumentScanLimitError` (422).

**What it brings.**

- Every query gives the same answer on every store; the shared suite checks the scan path too.
- A query too wide for its store fails clearly instead of reading a million billed documents.
- The first scan of each query shape is logged once, so developers see which filters to index.

**document-u8**

## Transactions on stores without interactive transactions (2026-11-07)

**Situation.** A record and its unique keys must be written together. Firestore wants every read
before any write; DynamoDB has only `TransactWriteItems`; Cosmos DB keeps a transaction inside one
partition.

**In NestJS.** Each SDK's transaction API is used directly, with its rules spread through the
service code.

**What Leyyo offers.** One `transaction(work)` for every store. Firestore, DynamoDB and Cosmos DB
run it on `BufferedTransaction`: reads go out at once and remember their CAS, writes are queued
and committed atomically with preconditions; documents only read are checked too.

```ts
const users = store.collection('users');
const emails = store.collection('unique_emails');
await store.transaction(async (tx) => {
  const user = await tx.get(users, 'u1');
  if (user !== undefined) {
    await tx.replace(users, user, { ...user.value, email }); // under the CAS it read
    await tx.insert(emails, email, { id: 'u1' });
  }
});
```

**What it brings.**

- The same transactional code on every store; a taken key is `DocumentExistsError`, a changed one
  `DocumentChangedError`, at the commit.
- Store limits that are mistakes in the code (over 100 items on DynamoDB, two partitions on Cosmos
  DB) are developer errors with a fix, not runtime surprises.

**document-u9**

## Cosmos DB: one container, transactions inside a partition (2026-11-07, todo [4])

**Situation.** A Cosmos DB container per collection, partitioned by id, cannot hold two documents in
one transaction, which leyyo/entity-mono needs for every write.

**In NestJS.** The Azure SDK; the partition design is the team's.

**What Leyyo offers.** A store has one container partitioned by `/pk`; a `partitioner` given to
`.native(...)` gives each document its value, so a transaction may span collections within one
value. A sort that needs a composite index fails with a developer error whose `fix` gives the
index. The shared suite passes on the Linux emulator; it has not been run on a real account yet
(todo [4]).

**What it brings.**

- Transactions on Cosmos DB, with the partition chosen by the application (a tenant, for example).
- No silent scans behind a missing index.

**document-u10**

## Busy is not down: one set of error classes (2026-11-15)

**Situation.** A throttled DynamoDB table, a Couchbase timeout and a lost MongoDB connection look
alike to a caller, but only the last should mark the store down and fail every call until it comes
back.

**In NestJS.** Each SDK throws its own errors (`ThrottlingException`, `RESOURCE_EXHAUSTED`, 429 of
Cosmos DB, `MongoNetworkError`); mapping them is left to every team.

**What Leyyo offers.** Every driver maps its errors to the same classes: `DocumentUnavailableError`
(503) only when the store cannot be reached, `DocumentQuotaError` (429) for throttling,
`DocumentTimeoutError` (504), `DocumentConflictError` (409), `DocumentAuthenticationError`.
Couchbase's ambiguous timeout and a Firestore write that ran out of `requestTimeoutMs` carry
`isAmbiguous: true`. `mapError(e, op)` is public. Only errors of the store take it down: an error
thrown by the work of `transaction(...)`, even a 503 of another service, comes out as it was thrown
and leaves the store up. A failed DNS lookup of a `mongodb+srv` URL is unavailable, with the network
codes of `@leyyo/core` found also in the error's `cause`.

On the Cosmos DB emulator an insert of a taken key is `DocumentExistsError` too (2026-12-23,
document-312): its preview build answers a 500 instead of the service's 409, which would turn a
create-if-absent of the application into a store failure on every developer machine; the driver
checks the key after such an answer, and only after an answer the service itself did not write.

**What it brings.**

- A load spike slows callers down without taking the store out.
- A caller knows when a write may have happened and must not be repeated blindly.
- Throttled `getMany` keys on DynamoDB are asked again with backoff before failing.
- A transaction whose work calls another service that is down does not take the store out with it.

**document-u11** document-t199, document-t201

## Timeouts that stop the server side too (2026-11-16)

**Situation.** The client gives up on a slow query, but `mongod` keeps running it; a forgotten
timeout lets a caller wait forever.

**In NestJS.** The SDK defaults, which differ per store and are often "no limit".

**What Leyyo offers.** Every driver has a default ceiling on its calls, a tuning field of its
config. MongoDB queries carry `maxTimeMS`, Couchbase sends its query timeout to the query service,
Firestore's deadlines reach the server. Firestore's client has no limit of a call besides its
deadlines and retries, so `requestTimeoutMs` (60 s) ends the caller's wait for a call of a
collection with `DocumentTimeoutError`, a write as ambiguous; the call itself runs on until its
gRPC deadline.

**What it brings.**

- No call waits forever, and no query runs on behind a caller that left.
- The settings are range-checked at `.attach()` (`leyyo.document.invalid-options`).

**document-u12** document-t200

## Regular expressions from users, checked (2026-11-16)

**Situation.** A list filter takes a pattern from the browser. An expression like `(a+)+` can stall
a store that backtracks.

**In NestJS.** Usually passed to `$regex` as it is.

**What Leyyo offers.** A regular expression runs only on a condition the calling code marked
`isRegexAllowed`; one that does not compile is `DocumentRegexInvalidError`, one outside the linear
subset (`linearPattern`, 2026-12-02) `DocumentRegexUnsafeError` with the reason, both 422. The
process runs an accepted one on a state machine, never on `RegExp`; MongoDB bounds it by the time
left of the call, and PCRE's match limit is `DocumentRegexLimitError` (422).

**What it brings.**

- No caller's expression costs more than 16 × 100 steps per character on any engine, and none
  blocks the event loop of the scan path.
- The same answers in the process and on the stores.

**document-u13** document-t222, document-t223, document-t224, document-t226, document-t229

## Unique and list indexes where the store has them (2026-11-07, 2026-11-13)

**Situation.** Some stores enforce unique indexes and index list elements, others do not; a caller
needs to know which.

**In NestJS.** Mongoose schema indexes for MongoDB; elsewhere by hand.

**What Leyyo offers.** `ensureIndex` with `unique` (MongoDB and the memory store enforce it and say
so in `hasUniqueIndexes`; a duplicate is `DocumentExistsError` with `index`) and `isList` (a
Couchbase array index, a MongoDB multikey index). Collections and indexes are made by their callers,
for example leyyo/entity-mono's `leyyo run entity.schema`, never on connect.

**What it brings.**

- `intersects` and `includes` filters use an index on Couchbase (checked with `EXPLAIN`).
- Capabilities a caller can read instead of guessing.

**document-u14**

## A memory store and a shared suite for every driver

**Situation.** Tests of code that uses a document store need a store that behaves like the real
one, and five drivers must not drift apart.

**In NestJS.** `mongodb-memory-server` runs a real MongoDB for tests; the other stores have
emulators or nothing.

**What Leyyo offers.** `DocumentMemory` of `@leyyo/document/testing` is a full store on the same
evaluator; `documentSuite` (of `@leyyo/document-testing`) and `documentUniqueSuite` are the tests every driver passes, run on the
memory store always and on the real servers when their keys are set.

**What it brings.**

- Fast unit tests with the semantics of production.
- A new driver is done when it passes the suite.
- Pages are the same everywhere: the key ends every order of `find` and the group keys every
  ordered or windowed `aggregate`, so a list read page by page (records with one state, groups
  with one count) never repeats or loses an entry, on the memory store as on the servers
  (document-t319, document-t320; Firestore's own direction in document-t321).
- A list shown newest first is the same list as oldest first, reversed: the key ends an order in
  the direction of its last term in every store, so "previous page" of one direction is "next
  page" of the other (document-t330, document-t331).
- The index a developer declares for a list is the one its pages need: `ensureIndex` ends it with
  the key on MongoDB, where it serves both directions, and on Couchbase, where it serves the
  ascending one. An index made before that keeps working and is named in a warning (document-t334,
  document-t336, document-t337, document-t339).

**document-u15**

## Health, metrics and optional stores

**Situation.** A store should appear in readiness checks and metrics, and a store the application
can live without should not stop its start.

**In NestJS.** `@nestjs/terminus` has a Mongoose indicator; the other stores and the metrics are
written by hand.

**What Leyyo offers.** `DocumentHost` registers a health check per store and `documentMetrics`
counts operations (`document_operations_total`, `document_operation_duration_seconds`);
`.optional()` lets the application start without a store and retries it in the background.

**What it brings.**

- Readiness, metrics and graceful degradation without wiring, the same on every store.

**document-u16**

## Migrations and seeds of a document store: `@leyyo/document-migrate` (2026-11-20)

**Situation.** Velo's product content lives in MongoDB. A new filter by category needs an index,
and the test environment needs demo bikes. Both must ship with the code, run once, and run in one
of the pods that start together.

**In NestJS.** A separate tool (migrate-mongo, umzug) with its own history and CLI; many teams
call `createIndex` at startup in every pod.

**What Leyyo offers.** `documentMigrations.define({ connection, version, name, up })` and
`documentSeeds.define(...)` on the engine of `@leyyo/migrate`: the history in a
`leyyo_migrations` collection of each store, one pod at a time through `migrateLock` on `@leyyo/lock`, `leyyo
migrate document --mongodb`, `DOCUMENT_MIGRATE_ON_START` (`leyyo start --migrate`). At start
they open only the stores they have steps for.

**What it brings.**

- The same rules as the SQL migrations: by version, once, a step gone is a warning.
- The same API on MongoDB, Couchbase, Firestore, DynamoDB and Cosmos DB: the lock lives in the lock
  store of the application, judged by its clock and fenced (2026-12-02; a lease document before).
- A pod that died while it held the lock does not block the next start: its lease runs out.
- A pod that does not run them reads the history at start without the lock and warns when it
  holds a step the code lacks (a pod of an older image on a newer schema; 2026-12-18,
  `DOCUMENT_MIGRATE_SHOULD_CHECK`).

**Why it is shaped this way.** Steps are TypeScript only (the user, 2026-11-20): an index or a
collection is one call of the store's API, and a common file format for five stores would be a
language of its own. A store has no transaction across collections and indexes, so steps are
written to run again; changes of the shape of records stay lazy where they can (the `upgrades`
of `@leyyo/entity`, on read).

**document-u17** document-t274

## DynamoDB queries through indexes (2026-12-23, todo document-5)

**Situation.** A DynamoDB table of a million orders is asked for the open ones of one customer.
A scan reads and bills the whole table for it; DynamoDB answers such a question cheaply only
through a `Query` on a key, and a document's fields are not keys.

**In NestJS.** The team designs key attributes by hand, keeps them in step in every write, writes
`KeyConditionExpression`s next to the filters and remembers which reads may be stale.

**What Leyyo offers.** `ensureIndex({ name, fields })` creates a global secondary index on the
first field (and the second as its sort key), keeps the key attributes of every document itself
and fills them for the documents written before. A query with an equality on the first field is a
`Query` on the index; a condition on the second narrows it; the rest stays the filter, so the
answer is that of the scan.

```ts
await orders.ensureIndex({ name: 'ix_orders_owner_total', fields: ['owner.id', 'total'] });
await orders.find({
  where: [
    { path: 'owner.id', op: 'eq', values: ['u1'] },
    { path: 'total', op: 'gte', values: [100] },
    { path: 'status', op: 'eq', values: ['open'] },
  ],
});
```

**What it brings.**

- The same query code as on every other store; the driver chooses the index by a fixed rule (the
  one that narrows most, then the name).
- A read that asks for consistency (`isConsistent`) never goes to an index, which DynamoDB serves
  eventually consistent only.
- An index is used only once it is filled, so creating one on a live table hides no document.
- Counts, sorted queries and groups read the index's key instead of the whole table.

**document-u18** document-t276, document-t277, document-t278, document-t279, document-t280,
document-t281, document-t282, document-t283, document-t284, document-t285, document-t286,
document-t287, document-t288, document-t289

## A DynamoDB index created while the service writes (2026-12-23, todo document-292)

**Situation.** Ten pods write orders; a migration task adds an index on `owner.id`. The pods
learn of it a moment later, and whatever they write in between has no key for the index. A query
through it would silently miss those orders, on a table too large to fill one document at a time.

**In NestJS.** The team stops the writers for the change, or backfills by hand afterwards and
hopes nothing was written during the backfill.

**What Leyyo offers.** `ensureIndex` lets a new index settle before it fills it: it waits until
every writing process has read the table's indexes again (`indexRefreshMs`, a minute, and a few
seconds for writes under way), fills the table in parallel segments under each document's CAS,
and only then lets queries use the index. No write pays for it.

```ts
// DOCUMENT_DYNAMODB_INDEX_REFRESH_MS=60000 in every process of the table
// DOCUMENT_DYNAMODB_INDEX_FILL_SEGMENT_COUNT=16 for a large table
await orders.ensureIndex({ name: 'ix_orders_owner', fields: ['owner.id'] });
```

**What it brings.**

- An index can be added to a live table: queries scan until it holds every document, then use it.
- No cost on writes: no extra read, no transaction around each write; one check of the clock.
- A fill that is as wide as the table allows (`indexFillSegmentCount`), writes only the documents
  that need it and never overwrites a concurrent change.
- The waits and the width are settings (`DOCUMENT_DYNAMODB_INDEX_WAIT_MS`, `_INDEX_REFRESH_MS`,
  `_INDEX_FILL_SEGMENT_COUNT`), not code.
- The price is stated: a new index takes at least 65 s by default, even on an empty table. Indexes
  asked at once share the wait and the scan (`Promise.all` of `ensureIndex`; `entitySchema` does it).

**document-u303** document-t293, document-t294, document-t295, document-t296, document-t297,
document-t298, document-t299, document-t300, document-t340, document-t341

## "This e-mail is taken" as the error of its field (2026-11-26)

**Situation.** A sign-up form must say "this e-mail is already taken" under the e-mail field. A
check before the write races (two requests both pass it), so a unique index must guard anyway;
and MongoDB reports the clash as error 11000 with the index name in the message, its fields in
`keyPattern` and the values in `keyValue`.

**In NestJS.** An async class-validator constraint queries the collection before the handler runs;
getting the model into it needs `useContainer(...)` and an `@Injectable()` constraint class
(nest#528). It races, costs a query per validation and tells strangers which addresses have
accounts; the 11000 that still comes is parsed by hand.

**What Leyyo offers.** Field rules stay synchronous and pure (rule-mono's `CONTRIBUTING.md`).
`DocumentExistsError` (409) of a broken unique index names the `index` and its `fields`, never the
values, on MongoDB and the memory store alike; the service maps it to its own error of the field,
one class for the kind (`{ entity, field }`), which a front end shows under that field. On the
stores without unique indexes the value is a key of its own, and `insert` fails the same way.

**What it brings.**

- The write is the check: one round trip, no race, no async validator, no DI inside one.
- No values in the params: an e-mail address never reaches a log line or an answer through the
  error.
- The shared suite checks the fields on every store with unique indexes.

**document-u207** document-t206

## A document store that opens on its first call (2026-11-27)

**Situation.** A service attaches a MongoDB store for its orders and a Couchbase store that only an
archive job reads. Its pods start often (autoscaling, deploys), and every start loads the MongoDB
driver and the Couchbase SDK, connects to both clusters and waits for them, though most pods never
touch the archive before they are replaced. A CLI task of the same image pays the same to read one
document.

**In NestJS.** `MongooseModule.forRoot` connects when the module starts (`lazyConnection` delays
only the connection; the library is imported with the module either way); Couchbase, Firestore,
DynamoDB and Cosmos DB clients made in custom providers are loaded and connected by hand, and
whether one opens early or late is decided per provider in code.

**What Leyyo offers.** A store opens on its first call (a call of a collection, a transaction, a
ping) or on `store.connect()`; its config is still read and checked at start, so a missing key
stops the start. The driver loads its SDK only when the store opens, and keeps it out of its main
entry (`@leyyo/document-mongodb/sdk`, `-couchbase/sdk`, `-firestore/sdk`, `-dynamodb/sdk`,
`-cosmos/sdk`). `.configure({ eager: true })`, `DOCUMENT_{DRIVER}_EAGER` or the area's
`DOCUMENT_EAGER` (which wins) open it at bootstrap again where that matters more; the memory store
is eager by default. The drivers built on the MongoDB and Couchbase stores (GridFS, search, vector,
time series) read `DOCUMENT_MONGODB_EAGER` / `DOCUMENT_COUCHBASE_EAGER` through their fallback. A
store attached later than the start of `DocumentHost` (inside a bootstrap or a ready hook of the
application, or while it runs) joins the same way, nothing to declare: its config is checked, its
first call opens it, an eager one opens at once, and it closes at shutdown (2026-12-23,
document-t304 … document-t311). With `@leyyo/document-migrate` its migrations and seeds of the
start follow it: a store attached inside a bootstrap hook has them before the ready stage, one
attached inside a ready hook before the application runs, the migrations always first and a
failing step stopping the start; a store attached while the application runs is migrated by the
application itself, `documentMigrate.migrate(['--mongodb', name])` (2026-12-23, document-t318). It
is told once per store that the steps of the start did not run for it, with the call as the fix
(the developer warning `leyyo.document.migrate.late.source`, 2026-12-23, sql-t461 of the sql
block, document-t342).

```ts
DocumentMongodb.configure(DOCUMENT_MONGODB_CONFIG); // checked at start, opened by its first call
DocumentCouchbase.create('archive').configure(DOCUMENT_COUCHBASE_CONFIG).attach(); // DOCUMENT_COUCHBASE_ARCHIVE_EAGER=true to open it at start
// DOCUMENT_EAGER=true: every store opens at start, without a code change
```

**What it brings.**

- A pod that never uses a store never connects nor loads its SDK; the start is shorter.
- The health check is `UP` (idle) without a ping until the store opens, so a store nobody used yet
  never takes a pod out of traffic.
- Concurrent first calls share one open.
- A first open that fails costs one call: a required store fails it and tries again on its next;
  an optional one is marked down, fails its calls at once and is opened again in the background.
- The cost moves to the first call: it pays the connect and the load, and a wrong secret or an
  unreachable server shows there, not at start. `DOCUMENT_EAGER=true` brings the start-time check
  back without a code change.
- Migrations and seeds at start open only the stores they have steps for.

**document-u213** document-t208, document-t209, document-t210, document-t211, document-t212

## Pages that survive what happens between them: keyset pages by `after` (2026-12-23, todo record-60)

**The need.** A job walks a set that changes while it walks: expired uploads it removes page by
page, runs it moves to another state, an export that takes minutes while users write. By
`offset`, every document that leaves an earlier page moves the later ones up, and the loop skips
as many as left; an insert before the page repeats one.

**The solution.** `find({ orderBy, limit, after })` reads the documents strictly after a place
in the order of the query, and `documentMatcher.position(last, orderBy)` makes the place of the
last document read. The order is the total one every ordered find already has (the order
fields, then the key), so a place is the order values and the key.

```ts
const orderBy = [{ path: 'expiresAtMs', direction: 'asc' }] as const;
let after: DocumentAfter | undefined;
for (;;) {
  const page = await uploads.find({ where, orderBy, limit: 100, ...(after ? { after } : {}) });
  const last = page.at(-1);
  if (last === undefined) break;
  await purge(page); // removes them: the next page is not moved by it
  after = documentMatcher.position(last, orderBy);
}
```

**What it brings.**

- Every document that stays is read once, whatever is removed, rewritten or inserted between two
  pages; the document of the place itself may be gone.
- One call in every store, never refused: MongoDB, Couchbase, Firestore and Cosmos DB read from
  the place in the store (a filter, a statement, a cursor); DynamoDB and CouchDB, which sort on
  the scan path of the base, have the place compared there.
- With an index of the conditions, the order and the key, a page costs its own documents on
  Couchbase and MongoDB, however deep it is: 100 index entries for the 13th page of 100 on
  Couchbase, 127 keys on MongoDB, against 1300 by `offset`.
- A place is plain data (`{ values, key }`), so it can be kept between runs or handed to a
  client as a cursor; a missing field is `undefined` there, which JSON would write as `null`.
- A mistake is said at once: `after` without an order, with an `offset`, or with a place of
  another shape is `leyyo.document.invalid-after`.

document-t324, document-t325, document-t326, document-t327, document-t328, document-t329,
document-t330, document-t331 (no use-case id assigned yet)

## At parity with NestJS

- MongoDB itself: `@nestjs/mongoose` gives a mature model layer on MongoDB (schemas, populate,
  middleware); leyyo/orm-mono's `@leyyo/orm-mongoose` keeps it for teams that want it.
- Named connections opened by the lifecycle and a `native` client for anything the base does not
  cover.

**document-u19**

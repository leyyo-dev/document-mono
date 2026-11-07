# Design

## 1. Drivers whose stores answer less than the query AST

Status: D1 to D5 built on 2026-11-07 in the base, with `canOrder` given the native conditions
too; D6 and D7 in the Firestore and DynamoDB drivers.
The open questions of 1.4 took the proposed answers until decided: the scan limit is on, 10 000.

### 1.1 The problem

`@leyyo/document` has one query AST: 32 operators, `any` over list elements, order, `limit` and
`offset`, `count`, groups with `count`, `sum`, `avg`, `min`, `max` and HAVING. The three drivers
written so far (Couchbase, MongoDB, PostgreSQL) compile all of it into their own query language,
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
documents read per call, 10 000 by default, set on the setup (`.scanLimit(n)`, a method of
`DocumentSetup`, so every driver has it; `0` refuses every scan).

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

Couchbase, MongoDB, PostgreSQL and the memory store keep the default. Firestore says yes only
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

Cosmos DB has transactions only inside one partition key, CouchDB none: both report
`hasTransactions: false`, and `transaction` fails with `leyyo.document.no-transactions`. A caller
that needs transactions checks `capabilities.hasTransactions` when it resolves its store.

#### D7. Keys

The base keeps its rule (not empty, at most 250 bytes, any characters). A driver whose store
limits keys maps them reversibly to its own ids, so callers never see it: Firestore and Cosmos
encode `/` (and Cosmos `\`, `?`, `#`) with percent escapes and `%` itself; CouchDB prefixes a key
starting with `_`. `get`, `find` and the transaction return the original key.

#### D8. Order of work

1. The base: `DocumentMatcher` (D1), the hooks and the scan path (D2), the scan limit and its
   error (D3), `canGroup` (D4), `BufferedTransaction` (D5). The memory store moves onto the
   matcher. The shared suite gains tests that run the scan path on the memory store (a memory
   collection that sends every condition to `rest`), so the evaluator path passes the same
   suite.
2. `@leyyo/document-firestore`, against the emulator.
3. `@leyyo/document-dynamodb`, against DynamoDB Local; one table per collection, the key as the
   partition key.
4. Cosmos DB and CouchDB only when a project asks for them (D6).

### 1.4 Open questions

1. The scan limit: 10 000 by default and on, or `0` (off) by default so every scan is opted into?
2. Cosmos DB and CouchDB: keep them in `workspaces.md` as stores without transactions, or drop
   them until a project needs one?
3. Unique indexes: decided and built on 2026-11-07. `DocumentIndex.unique`; MongoDB, PostgreSQL
   and the memory store enforce it and report `hasUniqueIndexes: true`, the other stores refuse
   it; a duplicate is `DocumentExistsError` with `index` in its params; `documentUniqueSuite`
   checks every driver.

## 2. Drivers on relational databases

Status: decided by the user on 2026-11-07; `@leyyo/document-postgres` follows it.

- Every driver on a relational database (PostgreSQL now; MySQL, MSSQL, Oracle and SQLite later)
  uses the table layout of `@leyyo/document-postgres`: one table per collection,
  `(key text PRIMARY KEY, value <json type> NOT NULL, cas text NOT NULL)`.
- The json type is the database's own: `jsonb` on PostgreSQL, `json` on MySQL, `nvarchar(max)`
  with `ISJSON` on MSSQL, `json` (or a `blob` checked as JSON) on Oracle, `text` with the JSON1
  functions on SQLite. Each driver compiles the query AST onto that type's functions.
- No typed column per field: the tables are not meant for BI. The columns are named `key`,
  `value` and `cas`, never `id` or `doc`, the names of `DocumentRecord` and of Couchbase; an `id`
  of a caller stays inside the document.
- Each driver builds on the database of its `@leyyo/sql-*` package (CONTRIBUTING,
  "Dependencies"), as `document-postgres` does on `@leyyo/sql-postgres`.

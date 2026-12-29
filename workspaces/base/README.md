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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 database
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/document

The document store base of the Leyyo platform for Node.js. A driver (`@leyyo/document-couchbase`,
...) creates a named store; this package gives every store and collection the same API, checks
keys, values and queries, and turns failures into its own errors.

```ts
import { documents } from '@leyyo/document';
import { DOCUMENT_COUCHBASE_CONFIG, DocumentCouchbase } from '@leyyo/document-couchbase';

DocumentCouchbase.configure(DOCUMENT_COUCHBASE_CONFIG); // `main`, DOCUMENT_COUCHBASE_*, opens on its first call

const products = documents.get('main').collection('products');
const record = await products.get('p1'); // { key, value, cas } | undefined
await products.replace('p1', next, { cas: record?.cas }); // DocumentChangedError when it changed
const found = await products.find({
  where: [{ path: 'brand.id', op: 'in', values: ['b1', 'b2'] }],
  orderBy: [{ path: 'createdAt', direction: 'desc' }],
  limit: 20,
});
```

| Method                                                                  | What it does                                                                                                               |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `get`, `getMany`, `exists`                                              | by key; `getMany` keeps the order                                                                                          |
| `insert`, `replace`, `upsert`, `remove`                                 | by key; `replace` and `remove` take a CAS                                                                                  |
| `patch(key, { set, unset })`                                            | writes and removes fields; missing ones are fine                                                                           |
| `increment(key, { delta, initial })`                                    | an atomic counter, e.g. for numeric ids                                                                                    |
| `find(query)`, `count(where)`                                           | the query AST; `select` returns some paths only; `after` reads a keyset page; `isConsistent` reads its own writes          |
| `aggregate({ where, groupBy, values, having, orderBy, limit, offset })` | groups with `count`, `sum`, `avg`, `min`, `max` (over numbers), and how many groups match                                  |
| `ensureIndex({ name, fields, where, unique, isList, isDescending })`    | run by a command, never on connect; `unique` only where `hasUniqueIndexes`                                                 |
| `ensureIndexes([...])`                                                  | several: at once where `hasConcurrentIndexes` (DynamoDB), else one after the other; at once, one that fails stops no other |
| `ensureCollection(indexes?)`                                            | creates the collection where the store needs that, on DynamoDB with the indexes given; run by a command, never on connect  |
| `store.transaction(async (tx) => ...)`                                  | all writes of the work or none                                                                                             |

A document is a JSON object; `null`, arrays and plain values are refused
(`leyyo.document.invalid-value`). The key is the last sort key of every `find`, so pages of one
order (`offset`, `limit`) never overlap or skip a document (document-t47, document-t125, document-t320). The key runs
in the direction of the last `orderBy` term, in every store (`documentMatcher.keyDirection`; Firestore's own rule, which the driver
writes into the query, document-t321): the ties of a descending order come greater key first, a descending read of an order of one
direction is the ascending read reversed, document for document, and an index of the order paths that ends with the key serves
it without a sort: both directions on MongoDB, the direction of the index on Couchbase (document-t330, document-t331, document-t334, document-t339).
`ensureIndex` makes such an index; see "Indexes and the key" below. Cosmos DB adds the key to every sort (a sort by a path then needs a composite
index of the path and the key; without it the query is
`leyyo.document.cosmos.missing-composite-index`, whose `fix` names the index). The groups of `aggregate` have the same rule: with an `orderBy`, a `limit` or an
`offset`, the `groupBy` paths the order does not name end it, ascending, so pages of groups never overlap or skip a group and groups that are
equal in the order come by their keys (document-t319); without all three the groups come as the store gives them. An error thrown by the work of a transaction rolls it back and
comes out as it was thrown; errors of the store (its calls on `tx`, the commit) are mapped like
those of every other call.

### Keyset pages

A `find` with `after` gives the documents strictly after a place in the order of the query: the
`orderBy` fields with their directions, then the key, exactly as the store writes that order (the
key in the direction of the last order field, in every store). The place is the order values and the key of the last document read;
`documentMatcher.position(record, orderBy)` makes it of a document the caller holds. Nothing that
happens before the place moves the page: a document that leaves an earlier page (removed, or
written out of the conditions), the document of the place itself being removed, an insert before
it. No document that stays is skipped or read twice, and one written behind the place is read when
its turn comes (document-t324, document-t325, document-t326, document-t328).

```ts
const orderBy = [{ path: 'expiresAtMs', direction: 'asc' }] as const;
let after: DocumentAfter | undefined;
for (;;) {
  const page = await uploads.find({
    where: [{ path: 'state', op: 'eq', values: ['uploading'] }],
    orderBy,
    limit: 100,
    ...(after === undefined ? {} : { after }),
  });
  const last = page.at(-1);
  if (last === undefined) {
    break;
  }
  await work(page); // may remove or rewrite the documents of the page
  after = documentMatcher.position(last, orderBy);
}
```

- `after` is `{ values, key }`: one value per `orderBy` term, in its order, and the key of the
  document. A field the document does not have is `undefined` there (`null` is the JSON `null`,
  another place of the order everywhere but on MongoDB, which sorts the two as one), so a place
  kept as JSON (a cursor handed to a client) must keep which values were missing:
  `JSON.stringify` writes `undefined` in an array as `null`.
- Only with an `orderBy`; an `offset` together with `after`, a place with another number of
  values than the order has terms, an empty key or a value that is no JSON value is the developer
  error `leyyo.document.invalid-after` (document-t327).
- With a `select`, the place of a document needs the `orderBy` paths among the selected ones; the
  page itself needs none of them.
- Never refused. Where the store sorts the query and can seek, the place is part of what it runs;
  where the base sorts a scan, the place is compared before the window; where the store sorts but
  cannot say the place, the base reads in the order of the query past it:

  | Store      | A keyset page                                                                                                                                                                                                                                            |
  | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | MongoDB    | in the filter: a range of the first order field and an `$or` ladder over the order fields and `_id`. A place with a list or an object: read past the place.                                                                                              |
  | Couchbase  | in the statement: the OR/AND comparison of the order fields and `META(d).id`, every value.                                                                                                                                                               |
  | Firestore  | a cursor (`startAfter` of the order values and the document id) on a query it sorts itself. With an inequality filter on a field the order does not name: read past the place. Other orders: the scan path.                                              |
  | Cosmos DB  | in the statement, on a query it sorts itself (one path with a condition): the comparison of the path and `c.k`, the types written out. A place with a list or an object: read past the place. Other orders: the scan path. Not run against a server yet. |
  | DynamoDB   | the scan path: the driver sorts nothing in the table, so `ExclusiveStartKey` (a place in the key order of one `Query`) is no place of an `orderBy`.                                                                                                      |
  | CouchDB    | the scan path: Mango sorts nothing for this driver, and its `bookmark` is a place of one result set, not of an order.                                                                                                                                    |
  | the memory | compared before the window.                                                                                                                                                                                                                              |

- The costs. A seek reads from the place: on MongoDB and Couchbase, with an index of the
  conditions' equality fields, the order fields and the key, a page costs its own documents (and
  on MongoDB the documents that share the place's first order value and come before it), where a
  page by `offset` reads everything before it. The scan path reads every document that matches, as
  every ordered find of those stores does, within the scan limit; with a place whose first value
  is a number or a string, the scan asks the store only for what is not surely before it. "Read
  past the place" is one ordered read from the first order value of the place on, `limit + 100`
  documents, four times larger each time the page is not full: its cost grows with the documents
  that share the place's first order value and come before it.
- Lists in an order field: MongoDB sorts a list by one of its elements, so a keyset page over a
  field that holds lists in some documents and other values in others may place those documents
  differently than the sort; keep one type per order field.

A condition on the elements of a list is `{ any, where }`: one element matches every condition,
whose paths start at the element, and it nests:
`{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt', values: [1] }] }`.

The conditions of a query are joined with AND; `{ or: [[...], [...]] }` joins branches with OR,
each branch an AND list (two branches or more, none empty), and nests with `any` and other `or`s:
`{ or: [[{ path: 'owner', op: 'eq', values: ['u1'] }], [{ path: 'shared', op: 'true' }]] }`.
MongoDB, Couchbase and Cosmos DB run it natively, DynamoDB when every part of it is native,
Firestore on the scan path of the base.

`matches` takes a wildcard pattern (`*` any run, `?` one character, never a line break; every
other character as it is) of at most `DOCUMENT_PATTERN_MAX_LENGTH` (100) characters, else
`DocumentPatternLengthError` (document-t80, document-t82). In JavaScript (the memory store, the scan path of the base) it runs
in linear time, compiled once per condition; the stores get it as an escaped, anchored regular
expression (document-t79, document-t83). Couchbase's RE2 runs `source` in linear time; MongoDB and Cosmos DB run PCRE, which
backtracks, so they get `atomicSource`: each `*` with the text after it is an atomic group that
takes the first place the text fits and never tries the others, so a pattern like
`*a*a*a*a*a*a*a*a*b` ends at once instead of hitting the engine's match limit (MongoDB fails the
whole query then) (document-t84, document-t85). Unlike `%` and `_` of SQL `LIKE`, `*` and `?` never match a line break (`\n`,
`\r`, U+2028, U+2029): the line breaks of the pattern and the text must be the same (document-t80). A regular expression written as `/.../` is refused with `DocumentRegexRefusedError`
unless the code that builds the condition allows one for that field (`isRegexAllowed: true`);
never set it from what a client sent. An allowed expression that does not compile is refused with
`DocumentRegexInvalidError`, and one outside the linear subset with `DocumentRegexUnsafeError`,
whose `reason` says what keeps it out.

**Behaviour change (2026-12-02, document-220): an allowed regular expression stays in a linear
subset, and the process runs it on a state machine.** Before, `queryCheck.pattern` refused only a
repeated group that repeats or has alternatives, so `/a*a*a*a*a*a*a*b/` and `/(a?){28}a{28}/`
passed: minutes of a blocked event loop on the scan path (DynamoDB, Firestore, the in-process rest
of every driver, the memory store) and PCRE kept busy on MongoDB and Cosmos DB. `linearPattern`
(exported) is a list of what is allowed: literal characters, `.`, `\d` `\w` `\s` and their
opposites, punctuation after a backslash, classes (`[a-z0-9_]`, `[^,;]`, no `[` inside), one repeat
after an atom (`?`, `*`, `+`, `{n}`, `{n,}`, `{n,m}`, numbers up to 100), `^` only first and `$`
only last; no groups, alternatives, backreferences, lookarounds, lazy or possessive repeats, `\b`,
`\x`, `\u`, `\p`. At most one unbounded repeat, and only after a leading `^`; the repeats of a
varying count (`?`, `{n,m}`) vary in at most 16 ways together; a match takes at most 100 characters
besides the unbounded repeat. So a backtracking engine tries at most 16 × 100 steps per place of the
text. What it refuses that passed before: alternatives (`/^(al|ga)/`: use `in`, or `/^[ag][la]/`),
groups (`/(ab)+/`), two unbounded repeats (`/^a+b*$/`), an unbounded repeat without `^` (`/err.*/`
is `/err/`; `/foo.*bar/` is the wildcard pattern `*foo*bar*`). `DocumentPattern.test` runs an
accepted expression as a state machine, every state at once, in text × 100 steps, never on
`RegExp` (200 000 characters against the worst accepted expressions in well under a second;
document-t223).
`atomicSource` of an expression (MongoDB, Cosmos DB) writes `.` as a class without line ends and a
last `$` as the end of the text, so PCRE reads them as `test` does (PCRE's `.` takes `\r`, U+2028
and U+2029, and its `$` matches before a final line break); `source` (Couchbase, RE2, linear
anyway) stays as written. Tests: document-t222 (refused and accepted), document-t223 (time),
document-t224 (the same answers as `RegExp`, also of `atomicSource`), document-t225
(`queryCheck.hasRegex`), document-t226 (every driver, the shared suite).

Errors: `DocumentExistsError`, `DocumentChangedError`, `DocumentNotCounterError` and
`DocumentConflictError` (409), `DocumentMissingError` (404), `DocumentScanLimitError`,
`DocumentPatternLengthError`, `DocumentRegexRefusedError`, `DocumentRegexInvalidError`,
`DocumentRegexUnsafeError` and `DocumentRegexLimitError` (422), `DocumentQuotaError` (429),
`DocumentUnavailableError` (503), `DocumentTimeoutError` (504), `DocumentAuthenticationError` and
`DocumentStoreError` for anything else (500). Only `DocumentUnavailableError` means the store cannot
be reached (refused or broken connection, DNS, server down); a busy store (throttling, a quota) is
`DocumentQuotaError` and a slow call `DocumentTimeoutError`, and both leave the store up.

What a store cannot run itself, the base runs: the driver splits the conditions (`splitWhere`)
and may say it cannot order or group a query (`canOrder`, `canGroup`); the base then reads the
driver's `scan` and applies the rest with `documentMatcher`, the same evaluator the memory store
uses. One call reads at most `store.scanLimit` documents (10 000, `scanLimit` of the options,
`0` refuses), else `DocumentScanLimitError`; the first scan of each shape is logged at `info`.
Drivers whose stores take no interactive transactions use `BufferedTransaction`: reads at once,
writes kept and committed by the driver under the CAS they read.

The operators of a condition are those of the `pag` rule; every operator except `null`,
`not-null`, `undefined` and `not-undefined` is false for a missing or `null` field, also the
`not-` ones, and comparisons match only fields of the value's own type.

A unique index (`unique: true`) lets no two documents that match its `where` have the same
values of its fields; a document missing one of them is left out. A write that breaks it fails
with `DocumentExistsError`, the index's name in its params (`index`), also inside a transaction.
MongoDB and the memory store enforce them (`hasUniqueIndexes`); the other stores refuse
one (`leyyo.document.no-unique-indexes`).

The error names the index's `fields` too (`error.fields`; MongoDB's `keyPattern`), never their
values (document-t206). "This e-mail is taken" is no validation rule: a check before the write races and tells
strangers which accounts exist, so the unique index (or the key, on a store without them) guards,
and the service turns the clash into its own error of the field, one class for the kind with the
field in its params, which a front end shows under that field:

```ts
try {
  await users.insert(id, { email, name });
} catch (e) {
  if (e instanceof DocumentExistsError && e.fields.includes('email')) {
    throw new FieldTakenError({ entity: 'user', field: 'email' });
  }
  throw e;
}
```

On a store without unique indexes the value itself is the key of a document of its own
(`insert` fails with `DocumentExistsError` when it is taken, `fields` empty): the service knows
which field that key stands for.

#### Indexes and the key

MongoDB and Couchbase end an index of `ensureIndex` with the key (`_id`, `META().id`), ascending, so a
page ordered by its fields is read from the index without a sort (document-t336, document-t339).
A `unique` index and a list index never get it. The price is a larger index, the bytes of the key
once per entry (4 000 documents with keys of 6 characters on MongoDB: 82 KB instead of 45 KB);
a read pays nothing for it.

An index of that name made earlier without the key stays as it is and in use: nothing is dropped
and the call does not fail. It is named once per process in the developer warning
`leyyo.document.keyless.index` (`collection`, `index`, `fields`, `key`, `hint`, `fix`). To get the
new form, drop the index in a maintenance window and call `ensureIndex` again; queries scan until
it is built (document-t337, document-t339).

A list index (`isList: true`) indexes the elements of one list field, for `intersects` and
`includes`: `ensureIndex({ name: 'ix_items_tags', fields: ['tags'], isList: true })`. It takes one
field, no `unique` and no `where` (`leyyo.document.invalid-list-index`). Couchbase makes an array
index (`DISTINCT ARRAY v FOR v IN tags END`), MongoDB a multikey index; Firestore and Cosmos DB
index the elements by themselves, DynamoDB and the memory store need none, so they make nothing.

A descending index (`isDescending: true`) serves lists from the newest on:
`ensureIndex({ name: 'ix_orders_newest', fields: ['status', 'createdAt'], isDescending: true })`.
Couchbase reads an index in its own direction only and makes every key of this one `DESC`; the
other stores read an index backward or take no order from one, and make the same index as without
it. An existing index of the name is kept, so give the descending one a name of its own
(document-t350, document-t351).

`@leyyo/document/testing` has `DocumentMemory` (for tests of code that uses a store:
`DocumentMemory.create().configure({}).attach()`, open from bootstrap on, or
`.configure({ eager: false })` to leave it for its first call; with `isNarrow: true` it answers nothing itself,
so every query takes the scan path and every transaction is buffered) and `documentSuite` (of `@leyyo/document-testing`) and
`documentUniqueSuite`, the tests every driver passes.

## Setup

Every driver (the leyyo `dsr` rule) has a class `Document{Driver}` on `DocumentBase<N, O, C>`, its
setup `Document{Driver}Setup`, an options type `Document{Driver}Options` (with `scanLimit`), a
config class `Document{Driver}Config` and its FQN `DOCUMENT_{DRIVER}_CONFIG`. `create(name?)` gives
the setup; the name is `main` without one.

| Method               | Takes                                                                               |
| -------------------- | ----------------------------------------------------------------------------------- |
| `.configure(value)`  | required, once: the options, or the config (FQN, class or arrow), read at bootstrap |
| `.native(options)`   | optional, once: the library's own options                                           |
| `.hook(h, options?)` | optional, repeatable: a hook of this connection only (see "Hooks")                  |
| `.optional()`        | optional, once: the application starts without it (see "Optional stores")           |
| `.attach()`          | adds the store to the pool (`documents.get(name)`); see "When a store opens"        |

The config of a driver is an on-demand section: an application that gives options sets none of
its keys. A store named other than `main` reads `DOCUMENT_{DRIVER}_{NAME}_*`.

The options every driver's options extend (`DocumentOptions`):

| Option            | What it does                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `scanLimit`       | the most documents one call reads where the base answers a query (10 000; `0` refuses)                                                    |
| `eager`           | opens the store at bootstrap instead of on its first call (see "When a store opens")                                                      |
| `connectionScope` | `process` (the default) or `request`: how long the client lives, in code only; `request` is reserved, every driver refuses it (see below) |

### Connection scope

`connectionScope` of the options (`DocumentConnectionScope`) says how long the client lives:
`process` (the default) opens it once (at bootstrap when the store is eager, else on its first call)
and shares it with every call until shutdown, so `native` is one object for the process. `request`
is for runtimes that forbid reusing a socket across requests (Cloudflare Workers): one client per
request, so `native` belongs to the request that reads it and is never kept in a field or across
requests. `store.connectionScope` tells the scope, once the config is loaded for a store that reads
its config.

- It is given in code only (`.configure({ connectionScope })`): no driver config reads it, since it
  follows the runtime, not the deployment.
- Every driver runs `process` only today (Couchbase, MongoDB, Firestore, DynamoDB, Cosmos DB and
  the memory store). `request` on one is the developer error `leyyo.document.unsupported-scope`,
  never ignored: at `.attach()` for options in code, or at start when a driver turns the values of
  its config into options that ask for it (document-t214). A driver that runs per request adds
  `request` to its `connectionScopes`.
- The scope does not change when a store opens: a `process` store is still left for its first call
  unless it is eager.
- A store of the `request` scope never opens at start, also on a driver that opens at start by
  default: `eager: true` in its options, or `DOCUMENT_{DRIVER}_EAGER` in its driver's config, is the
  developer error `leyyo.document.eager-request`, at `.attach()` for options in code or at start for
  a config, and `DOCUMENT_EAGER=true` fails the start with it too while such a store is attached
  (document-t215).

## When a store opens

A document store only takes the application's calls (its `direction` is `outbound`; nothing
inbound mounts on it, `leyyo.core.connections.inbound-on-outbound`), so a store opens on its first
call (a call of a collection, a transaction, a ping) or on `store.connect()`, not at bootstrap.
Until then its driver has loaded no SDK (Couchbase, MongoDB, Firestore, DynamoDB, Cosmos DB) and
made no client; concurrent first calls share one open.

- `DocumentHost` reads and checks the config of every attached store at bootstrap, opened or not:
  a missing or wrong key stops the start.
- A store may be attached later than that: inside a bootstrap or a ready hook of the
  application (a driver chosen by the config, loaded with `await import(...)`), or while the
  application runs. `DocumentHost` takes it in as it is attached, nothing to declare: its first
  call opens it, it has its health check and closes at shutdown. During the start its config is
  checked and an eager one opened before the application runs, so a wrong key or an unreachable
  server still stops the start (the `ready` or `verify` hook `DocumentHost.connectLate`); while the
  application runs such a failure is logged as an error and the call fails
  (document-t304 … document-t309, document-t311). `@OnBootstrap({ before: [DocumentHost] })` is not needed for it (it works too, document-t310). The
  module of `@leyyo/document` (or a driver) must be imported before `lifecycle.start()`, as for every
  class with hooks: a host first loaded by an `import()` inside a hook never joins the start.
- A config reference the driver cannot read is a developer error with core's keys, the same in every
  area: `leyyo.core.config.no-config` when the setup is built (`.attach()`, or the start for a setup
  that is not attached) and the driver has no config, so it takes options only, or its config is not
  a `@Config` class (for a name other than `main`); `leyyo.core.config.wrong-config` when the
  options are read at start and the reference names another driver's config. Both carry `area`
  (`document`) and `name` (the store) in their params; `wrong-config` adds `expected` and `actual`,
  the two config classes.
- A wrong secret or a server that is down shows on the first call, which fails with the error of
  the open (`DocumentUnavailableError` for a server it cannot reach); a required store tries to
  open again on its next call, an optional one is marked down and opened again in the background
  (see "Optional stores"). After shutdown no call opens it again.
- **Behaviour change (2026-12-25): an open that is given up ends at once.** An aborted open
  (`store.connect(signal)`, `CONNECTIONS_OPEN_TIMEOUT_MS`, a shutdown) fails with
  `DocumentUnavailableError` (`reason: 'aborted'`) also when the library of the driver takes no
  signal; before, it waited for the library's own timeouts. The client that opens late is closed,
  and never replaces the one a later call opened (document-t381, document-t378). For that a
  driver's `open` returns `DocumentOpened`: `keep()` takes the client into the store, `close()`
  gives it back unused; a driver that returns nothing keeps its client itself. When `keep()` throws
  the client is closed and the error comes out (document-t379).
- **Behaviour change (2026-12-25): a `connect` during a `close` opens after it.** Before, the store
  could stay open with its hooks told nothing, or `closed` last. A second `close` meanwhile waits
  for the first (document-t376). The `connect` waits at most `CONNECTIONS_OPEN_TIMEOUT_MS` for the
  close, then fails with `DocumentUnavailableError` (`reason: 'closing'`, document-t390), and a
  caller that joins an open in flight gives up at its own `signal` while the open goes on
  (document-t391). A close that failed never keeps the next one from closing (document-t389).
- `store.connect()` opens a store left for its first call through its state in `connections` of
  `@leyyo/core`, so its health check pings it from then on.
- The health check of a store that has not opened yet is `UP` (`connection: idle`) without a ping,
  so readiness does not wait for it and the check never opens it (test-t150 of the contract
  suite).
- `.native` before the open throws the developer error `leyyo.document.not-open`: await
  `store.connect()` first, read it after a call, or make the store eager.
- The memory store (`DocumentMemory`) opens nothing real and loads no library, so it opens at
  bootstrap by default; `eager: false` leaves it for its first call too. Its `native` throws
  `leyyo.document.not-open` while it is closed, as a driver's does.
- The migrations and seeds of `@leyyo/document-migrate` that run at start open only the stores they
  have steps for.

An eager store opens at bootstrap; a required one that cannot open stops the start. Whether a store
is eager, the first that is set wins:

| Where                                                                                                  | Reaches                             |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| `DOCUMENT_EAGER` (`DocumentConfig`, `DOCUMENT_CONFIG`)                                                 | every document store of the process |
| `eager` of its options: `.configure({ eager })`, or `DOCUMENT_{DRIVER}_EAGER` when it reads its config | that store                          |
| the driver's default (`static defaultEager`)                                                           | off; on for the memory store        |

```ts
DocumentMongodb.configure(DOCUMENT_MONGODB_CONFIG); // checked at start, opened by its first call
DocumentCouchbase.named('catalog').configure({ ...options, eager: true }); // opened at bootstrap
```

`DOCUMENT_EAGER=true` makes operations open every store at start without a code change;
`DOCUMENT_EAGER=false` leaves every one, the memory store too, for its first call. A store named
other than `main` reads its own key, `DOCUMENT_{DRIVER}_{NAME}_EAGER`
(`DOCUMENT_MONGODB_AUDIT_EAGER`). `store.$leyyo.isEager()` tells what was decided, once the config
is loaded. The drivers built on the MongoDB and Couchbase stores (GridFS of bucket-mono, the
MongoDB and Couchbase drivers of search-mono and vector-mono, the MongoDB driver of
timeseries-mono) take `eager` too: their own `{FORK}_EAGER` key wins, and
`DOCUMENT_MONGODB_EAGER` / `DOCUMENT_COUCHBASE_EAGER` reach them through the fallback of their
config. `DOCUMENT_EAGER` reaches only the document pool.

## Optional stores

Every store is required: an eager one that cannot open at bootstrap stops the start, and one that
opens on its first call fails that call. A store the application can run without says so where it
is defined:

```ts
DocumentMongodb.named('audit').configure(DOCUMENT_MONGODB_CONFIG).optional();
```

When it cannot open, it is logged once as down (`connections` of `@leyyo/core`) and tried again in
the background; its operations and those of its collections fail at once with
`DocumentUnavailableError` until it is back, logged once too. An operation that fails with
`DocumentUnavailableError` marks it down the same way; any other error, `DocumentQuotaError` and
`DocumentTimeoutError` among them, leaves it up. Only errors of the store count: an error thrown by
the work of a transaction, even a `ServiceUnavailableError` of another service, comes out as it was
thrown and never marks the store down (document-t199). Its health check shows `required: false`.

## Health and metrics

`DocumentHost` registers a non-critical health check per store, `document-<name>` (`ping`; `UP`
and idle until the store opens), in
`healthChecks` of `@leyyo/core`, and `documentMetrics` measures the operations of the collections
and the stores through `metricFactory` of `@leyyo/core`, creating its metrics at their first use:

| Metric                                | Labels                       |
| ------------------------------------- | ---------------------------- |
| `document_operations_total`           | `connection`, `op`, `result` |
| `document_operation_duration_seconds` | `connection`, `op`           |

`connection` is the store's name. `op` is the method in kebab-case: `get`, `get-many`, `exists`,
`insert`, `replace`, `upsert`, `patch`, `remove`, `increment`, `find`, `count`, `aggregate`,
`ensure-collection`, `ensure-index` and `transaction`. `result` is `ok`, `not-found` (`get` found nothing, or
`DocumentMissingError`), `conflict` (`DocumentExistsError`, `DocumentChangedError`) or `error`.
Keys and queries never become labels, and `ping` is not measured (document-t74).

The package never depends on `@leyyo/app-infra`: when the application imports it, it plugs
itself into these contracts, runs the checks and serves the metrics; without it nothing is checked
or measured (test-t26, test-t41 of the contract suite). A test plugs the recorder of `testTool.infra()` (`@leyyo/core/testing`) instead.

## Hooks

An application that keeps a registry of its sources (or any other listener) attaches hooks to the
pool; they are told when a store opens and closes:

```ts
documents.hook({ opened: (e) => registry.add(e), closed: (e) => registry.remove(e) });
documents.hook(transport, { digestKey: { id: 'k1', secret: hookKey } }); // a HookTransport
```

`opened` (`SourceOpened`) carries the area (`document`), the driver (`tech`, its class), the name,
how it was configured (options or a config, its section and where each key came from), the resolved
options and whether `.native(...)` was given; `closed` (`SourceClosed`) carries how long it was
open. A field marked `@Secret()` in the driver's config (a password, a URL, a Cosmos DB key) goes
out as an HMAC digest with the hook's `digestKey`, and is left out without one; objects only code
gives are left out too. A transport sends them on `document.opened` and `document.closed`. Hooks
never delay or fail the store; nothing is built while none is attached (test-t31, test-t32 of the
contract suite). The contract is in
`docs/hooks.md` of leyyo/common-mono.

A hook is attached at three levels:

| Level             | Call                                                                | Reaches                    |
| ----------------- | ------------------------------------------------------------------- | -------------------------- |
| every source      | `sourceHooks.hook(h, { override? })` of `@leyyo/core`               | every connection, any area |
| the document area | `documents.hook(h, { override? })`                                  | every store of the area    |
| one store         | `DocumentMongodb.create('reports').configure(...).hook(h).attach()` | that store only            |

A store without hooks of its own sends to the defaults (every source, then the area). A store with
hooks of its own sends only to them; a default attached with `override: true` takes its events
anyway, and its own hooks are skipped then. `.hook(...)` may be called several times on a setup,
each call adding a hook. The precedence is in section 1.1 of `docs/hooks.md` of leyyo/common-mono.

<!-- lists:start -->

## Environment variables

| Key              | Type                 | Default    | Secret | Aliases |
| ---------------- | -------------------- | ---------- | ------ | ------- |
| `DOCUMENT_EAGER` | boolean \| undefined | (optional) |        |         |

`DocumentConfig` (`DOCUMENT_CONFIG`): `true` opens every document store at start, `false` leaves every one for its first call; it wins over the `eager` of each store (`DOCUMENT_{DRIVER}_EAGER`, `.configure(...)`).

## Errors

The error classes the package defines.

| Error                         | Status | Extends                     | Message                                                                                              |
| ----------------------------- | ------ | --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `DocumentAuthenticationError` | 500    | `BaseError`                 | Document store {{connection}} refused the credentials ({{op}})                                       |
| `DocumentChangedError`        | 409    | `ConflictError`             | The {{collection}} document {{key}} changed since it was read                                        |
| `DocumentConflictError`       | 409    | `ConflictError`             | Document store {{connection}} stopped the call for a conflicting write ({{op}})                      |
| `DocumentExistsError`         | 409    | `ConflictError`             | The {{collection}} document {{key}} already exists                                                   |
| `DocumentMissingError`        | 404    | `NotFoundError`             | The {{collection}} document {{key}} does not exist                                                   |
| `DocumentNotCounterError`     | 409    | `ConflictError`             | The {{collection}} document {{key}} is not a counter                                                 |
| `DocumentPatternLengthError`  | 422    | `UnprocessableContentError` | The pattern of {{path}} is longer than {{limit}} characters                                          |
| `DocumentQuotaError`          | 429    | `TooManyRequestsError`      | Document store {{connection}} refused the call: a limit was reached ({{op}})                         |
| `DocumentRegexInvalidError`   | 422    | `UnprocessableContentError` | The regular expression of {{path}} does not compile                                                  |
| `DocumentRegexLimitError`     | 422    | `UnprocessableContentError` | Document store {{connection}} stopped a regular expression at the match limit of its engine ({{op}}) |
| `DocumentRegexRefusedError`   | 422    | `UnprocessableContentError` | The pattern of {{path}} may not be a regular expression                                              |
| `DocumentRegexUnsafeError`    | 422    | `UnprocessableContentError` | The regular expression of {{path}} is outside the linear subset: {{reason}}                          |
| `DocumentScanLimitError`      | 422    | `UnprocessableContentError` | The query reads more than {{limit}} {{collection}} documents ({{op}})                                |
| `DocumentStoreError`          | 500    | `BaseError`                 | Document store {{connection}} failed ({{op}})                                                        |
| `DocumentTimeoutError`        | 504    | `GatewayTimeoutError`       | Document store {{connection}} did not finish the call in time ({{op}})                               |
| `DocumentUnavailableError`    | 503    | `ServiceUnavailableError`   | Document store {{connection}} is unavailable ({{op}})                                                |

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                | Message                                                                                                                            |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `leyyo.document.duplicate-name`     | A document store named "\<connection.name>" is already attached                                                                    |
| `leyyo.document.eager-request`      | \<driver> (\<name>) opens a client per request and cannot open at start (\<given>)                                                 |
| `leyyo.document.invalid-after`      | <reason> (e.g. after needs an orderBy, after and offset never come together)                                                       |
| `leyyo.document.invalid-collection` | The collection name "\<name>" of the document store "\<store.name>" is not valid                                                   |
| `leyyo.document.invalid-condition`  | or needs two branches or more, none empty / any needs a condition                                                                  |
| `leyyo.document.invalid-group`      | a query of groups has a groupBy or a value / a value has a name of its own: letters, digits and _ / unknown function / 4 more      |
| `leyyo.document.invalid-increment`  | The counter step of the collection "\<name>" is not valid                                                                          |
| `leyyo.document.invalid-index`      | The index "\<index.name>" of the collection "\<name>" is not valid                                                                 |
| `leyyo.document.invalid-key`        | A document key of the collection "\<name>" is empty or longer than 250 bytes                                                       |
| `leyyo.document.invalid-list-index` | The list index "\<index.name>" of the collection "\<name>" has one field, is not unique and has neither conditions nor a direction |
| `leyyo.document.invalid-name`       | The document store name "\<given>" must be kebab-case                                                                              |
| `leyyo.document.invalid-options`    | The document store setting \<option> must be \<expected>                                                                           |
| `leyyo.document.invalid-path`       | The document path "\<path>" is not valid                                                                                           |
| `leyyo.document.invalid-scan-limit` | The scan limit of the document store "\<name>" must be a non-negative integer                                                      |
| `leyyo.document.invalid-value`      | A document of the collection "\<name>" is not a JSON object                                                                        |
| `leyyo.document.invalid-window`     | The \<name> of a document query must be a non-negative integer                                                                     |
| `leyyo.document.missing-options`    | The document setup "\<_name>" needs .configure(...) before .attach()                                                               |
| `leyyo.document.no-scan`            | The \<store.tech> driver left a query of the collection "\<name>" to the base but cannot scan it                                   |
| `leyyo.document.no-transactions`    | The document store "\<name>" (\<tech>) has no transactions                                                                         |
| `leyyo.document.no-unique-indexes`  | The document store "\<store.name>" (\<store.tech>) enforces no unique indexes                                                      |
| `leyyo.document.not-found`          | No document store named "\<name>" is attached                                                                                      |
| `leyyo.document.not-open`           | The documents of the memory store "\<name>" exist once the store is connected                                                      |
| `leyyo.document.not-read`           | A transaction replaces or removes a record of the collection "\<collection.name>" it did not read                                  |
| `leyyo.document.unsupported-scope`  | \<driver> (\<name>) does not run with the connection scope \<scope>                                                                |

## Literals

| Type                      | List                           | Values                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DocumentAggregate`       | `DocumentAggregateItems`       | `count`, `sum`, `avg`, `min`, `max`                                                                                                                                                                                                                                                                                                                                           |
| `DocumentConnectionScope` | `DocumentConnectionScopeItems` | `process`, `request`                                                                                                                                                                                                                                                                                                                                                          |
| `DocumentOp`              | `DocumentOpItems`              | `null`, `not-null`, `undefined`, `not-undefined`, `true`, `false`, `empty-array`, `not-empty-array`, `eq`, `not-eq`, `gt`, `gte`, `lt`, `lte`, `starts`, `not-starts`, `ends`, `not-ends`, `matches`, `not-matches`, `contains`, `not-contains`, `between`, `not-between`, `in`, `not-in`, `includes`, `not-includes`, `intersects`, `not-intersects`, `exists`, `not-exists` |

<!-- lists:end -->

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

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document

The document store base of the Leyyo platform for Node.js. A driver (`@leyyo/document-couchbase`,
...) creates a named store; this package gives every store and collection the same API, checks
keys, values and queries, and turns failures into its own errors.

```ts
import { documents } from '@leyyo/document';
import { CouchbaseStore } from '@leyyo/document-couchbase';

CouchbaseStore.create('main').attach(); // COUCHBASE_*, read when it connects at bootstrap

const products = documents.get('main').collection('products');
const record = await products.get('p1'); // { key, value, cas } | undefined
await products.replace('p1', next, { cas: record?.cas }); // DocumentChangedError when it changed
const found = await products.find({
  where: [{ path: 'brand.id', op: 'in', values: ['b1', 'b2'] }],
  orderBy: [{ path: 'createdAt', direction: 'desc' }],
  limit: 20,
});
```

| Method                                                                  | What it does                                                                              |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `get`, `getMany`, `exists`                                              | by key; `getMany` keeps the order                                                         |
| `insert`, `replace`, `upsert`, `remove`                                 | by key; `replace` and `remove` take a CAS                                                 |
| `patch(key, { set, unset })`                                            | writes and removes fields; missing ones are fine                                          |
| `increment(key, { delta, initial })`                                    | an atomic counter, e.g. for numeric ids                                                   |
| `find(query)`, `count(where)`                                           | the query AST; `select` returns some paths only; `isConsistent` reads its own writes      |
| `aggregate({ where, groupBy, values, having, orderBy, limit, offset })` | groups with `count`, `sum`, `avg`, `min`, `max` (over numbers), and how many groups match |
| `ensureIndex({ name, fields, where, unique })`                          | run by a command, never on connect; `unique` only where `hasUniqueIndexes`                |
| `ensureCollection()`                                                    | creates the collection where the store needs that; run by a command, never on connect     |
| `store.transaction(async (tx) => ...)`                                  | all writes of the work or none                                                            |

A condition on the elements of a list is `{ any, where }`: one element matches every condition,
whose paths start at the element, and it nests:
`{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt', values: [1] }] }`.

Errors: `DocumentExistsError` and `DocumentChangedError` (409), `DocumentMissingError` (404),
`DocumentScanLimitError` (422), `DocumentUnavailableError` (503), `DocumentStoreError` for
anything else.

What a store cannot run itself, the base runs: the driver splits the conditions (`splitWhere`)
and may say it cannot order or group a query (`canOrder`, `canGroup`); the base then reads the
driver's `scan` and applies the rest with `documentMatcher`, the same evaluator the memory store
uses. One call reads at most `store.scanLimit` documents (10 000, `.scanLimit(n)` on the setup,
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

`@leyyo/document/testing` has `MemoryDocumentStore` (for tests of code that uses a store; with
`.narrow()` it answers nothing itself, so every query takes the scan path and every transaction
is buffered) and `documentSuite` and `documentUniqueSuite`, the tests every driver passes.

## Health and metrics

When the application has imported `@leyyo/app-infra`, `DocumentHost` gives every store a
non-critical health check, `document-<name>` (`ping`), and `documentMetrics` measures the
operations of the collections and the stores on the metrics endpoint:

| Metric                                | Labels                       |
| ------------------------------------- | ---------------------------- |
| `document_operations_total`           | `connection`, `op`, `result` |
| `document_operation_duration_seconds` | `connection`, `op`           |

`connection` is the store's name. `op` is the method in kebab-case: `get`, `get-many`, `exists`,
`insert`, `replace`, `upsert`, `patch`, `remove`, `increment`, `find`, `count`, `aggregate`,
`ensure-collection`, `ensure-index` and `transaction`. `result` is `ok`, `not-found` (`get` found nothing, or
`DocumentMissingError`), `conflict` (`DocumentExistsError`, `DocumentChangedError`) or `error`.
Keys and queries never become labels, and `ping` is not measured. Without `@leyyo/app-infra`
nothing is measured.

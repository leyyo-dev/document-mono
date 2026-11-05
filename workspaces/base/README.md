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
| `find(query)`, `count(where)`                                           | the query AST; `isConsistent` reads its own writes                                        |
| `aggregate({ where, groupBy, values, having, orderBy, limit, offset })` | groups with `count`, `sum`, `avg`, `min`, `max` (over numbers), and how many groups match |
| `ensureIndex({ name, fields, where })`                                  | run by a command, never on connect                                                        |
| `store.transaction(async (tx) => ...)`                                  | all writes of the work or none                                                            |

A condition on the elements of a list is `{ any, where }`: one element matches every condition,
whose paths start at the element, and it nests:
`{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt', values: [1] }] }`.

Errors: `DocumentExistsError` and `DocumentChangedError` (409), `DocumentMissingError` (404),
`DocumentUnavailableError` (503), `DocumentStoreError` for anything else.

The operators of a condition are those of the `pag` rule; every operator except `null`,
`not-null`, `undefined` and `not-undefined` is false for a missing or `null` field, also the
`not-` ones, and comparisons match only fields of the value's own type.

`@leyyo/document/testing` has `MemoryDocumentStore` (for tests of code that uses a store) and
`documentSuite`, the tests every driver passes.

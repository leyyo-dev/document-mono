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

                                        ░██       ░██
                                        ░██       ░██
 ░███████  ░███████ ░██    ░██ ░███████ ░████████ ░████████  ░██████  ░███████  ░███████
░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██      ░██░██       ░██    ░██
░██       ░██    ░██░██    ░██░██       ░██    ░██░██    ░██ ░███████ ░███████ ░█████████
░██    ░██░██    ░██░██   ░███░██    ░██░██    ░██░███   ░██░██   ░██       ░██░██
 ░███████  ░███████  ░█████░██ ░███████ ░██    ░██░██░█████  ░█████░██░███████  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 couchbase

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document-couchbase

The Couchbase driver of the Leyyo document store: KV operations, SQL++ queries and transactions.
It is the only package that installs the Couchbase SDK; applications import it from here
(`import { couchbase } from '@leyyo/document-couchbase'`).

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-couchbase
```

```ts
CouchbaseStore.create('main').attach(); // COUCHBASE_URL, _USERNAME, _PASSWORD, _BUCKET, _SCOPE
CouchbaseStore.create('archive')
  .couchbase({
    url,
    username,
    password,
    bucket: 'archive',
    durability: couchbase.DurabilityLevel.Majority,
  })
  .attach();
```

- What `.couchbase({ ... })` leaves out comes from `CouchbaseConfig` (`COUCHBASE_*`) when the
  store connects; the password is a secret.
- Transactions use durability `none` by default, which suits a single node; set `majority` on a
  cluster with replicas.
- `collection.ensureCollection()` creates the collection in the store's scope and waits until it
  takes requests; queries need an index (a primary one at least), made by `ensureIndex` or a
  command. Run both from a command, never on connect.
- `exists` and `not-exists` compile to `TYPE(x) = "object"` and `ARRAY_INTERSECT`, never
  `IS_OBJECT(x) AND EVERY ... OBJECT_NAMES(x)`: the planner of Couchbase 7.6 overflows its stack on
  that form and the query service dies.
- Tests: `COUCHBASE_URL=couchbase://localhost COUCHBASE_USERNAME=... COUCHBASE_PASSWORD=... npm test`
  runs the shared suite in a collection of its own in `leyyo_test`, dropped at the end.

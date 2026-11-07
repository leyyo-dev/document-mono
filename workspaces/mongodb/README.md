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

                                                              ░██░██
                                                              ░██░██
░█████████████  ░███████ ░████████  ░████████ ░███████  ░████████░████████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██   ░███░██    ░██░██   ░███░███   ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░█████░██ ░███████  ░█████░██░██░█████
                                          ░██
                                    ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 mongodb

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document-mongodb

The MongoDB driver of the Leyyo document store: keys with CAS checks, filters, aggregations and
transactions. It is the only package that installs the MongoDB driver; applications import it from
here (`import { mongodb } from '@leyyo/document-mongodb'`). It also works with servers that speak
the MongoDB protocol: AWS DocumentDB, Azure Cosmos DB (MongoDB API) and FerretDB, as far as they
support the operators below.

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-mongodb
```

```ts
MongoStore.create('main').attach(); // MONGODB_URL, _DATABASE, _USERNAME, _PASSWORD
MongoStore.create('archive').mongo({ url, database: 'archive', maxPoolSize: 20 }).attach();
```

- `.mongo({ ... })` takes the driver's client options as well. `MongoConfig` (`MONGODB_*`) is
  read only when the code leaves out the URL or the database; the URL and the password are
  secrets.
- A document is kept as `{ _id: key, _cas, ...body }`. A body or a patch never writes `_id` or
  `_cas` (`leyyo.document.mongodb.reserved-field`). A document written by another program without
  `_cas` reads without a CAS and gets one on its next write. Keys are strings; documents with an
  `ObjectId` key are not reached.
- A counter is a document `{ value }`, changed on the server, so increments are atomic.
- Every condition runs as an exact `$expr` (MongoDB 5.0 or later), so arrays are never matched
  element by element and values of another type never compare. Conditions an index can answer also
  get a looser query before it, so `ensureIndex` indexes are used.
- `ensureIndex` keeps the conditions MongoDB takes in a partial index (equality, ranges, booleans,
  presence); the rest are left out, so the index covers more documents than asked.
- A unique index is a partial unique index of MongoDB: every field `$exists`, so a document missing
  one is left out, and its conditions, which may only be equality, booleans, ranges and presence
  (`leyyo.document.mongodb.unique-condition` otherwise). `undefined` becomes `null` equality, which
  also takes a null field. A duplicate fails with `DocumentExistsError` and the index's name. On an
  array field MongoDB compares the elements.
- Transactions need a replica set or a sharded cluster; a standalone server refuses them.
- Sorting follows MongoDB: a list sorts by its least or greatest element, and types sort in BSON
  order.
- Tests: `MONGODB_URL='mongodb://127.0.0.1:57027/?directConnection=true' npm test` runs the shared
  suite in a collection of its own in `leyyo_test`, dropped at the end. A single-node replica set
  for it:

  ```bash
  docker run -d --name documentmono-mongo -p 57027:27017 mongo:8 --replSet rs0 --bind_ip_all
  docker exec documentmono-mongo mongosh --eval 'rs.initiate({_id:"rs0",members:[{_id:0,host:"localhost:27017"}]})'
  ```

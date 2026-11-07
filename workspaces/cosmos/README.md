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

 ░███████  ░███████  ░███████ ░█████████████  ░███████  ░███████
░██    ░██░██    ░██░██       ░██   ░██   ░██░██    ░██░██
░██       ░██    ░██ ░███████ ░██   ░██   ░██░██    ░██ ░███████
░██    ░██░██    ░██       ░██░██   ░██   ░██░██    ░██       ░██
 ░███████  ░███████  ░███████ ░██   ░██   ░██ ░███████  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 cosmos
🟩 azure

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document-cosmos

The Azure Cosmos DB (NoSQL API) driver of the Leyyo document store. It is the only package that
installs the Cosmos DB SDK; applications import it from here
(`import { cosmos } from '@leyyo/document-cosmos'`). For Cosmos DB's MongoDB API (RU or vCore)
use `@leyyo/document-mongodb` instead.

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-cosmos
```

```ts
CosmosStore.create('main').attach(); // COSMOS_ENDPOINT, COSMOS_KEY, COSMOS_DATABASE
CosmosStore.create('archive').cosmos({ endpoint, aadCredentials, database: 'archive' }).attach();
```

- `.cosmos({ ... })` takes the SDK's client options as well (`key`, or `aadCredentials` for Entra
  ID). `CosmosConfig` (`COSMOS_*`) is read when the code gives no endpoint or no database; the key
  is a secret.
- A collection is a container partitioned by `/id`: every document is a logical partition of its
  own. `collection.ensureCollection()` creates the database and the container (`ensureContainer()` is
  its old name); run it from a
  command, never on connect. An item is `{ id, k: key, v: body }`; the id is the key when Cosmos
  DB takes it (at most 255 characters, no `/ \ ? #`), otherwise `~` and its SHA-256. The CAS is
  the item's ETag.
- Every condition runs in Cosmos DB's SQL, with the semantics of the base: paths in bracket form
  never step into arrays, values of another type never match (Cosmos DB compares them as
  undefined, so the `not-` operators check the type themselves), `any` is an `EXISTS` subquery.
- Cosmos DB sorts by one path without a composite index and leaves out items that lack it, so it
  sorts by one path that a condition has; other sorts, and every `aggregate` (Cosmos DB has no
  HAVING), run on the scan path of the base, within the store's scan limit.
- No transactions (`hasTransactions: false`): those of Cosmos DB stay inside one partition key,
  one document here. No unique indexes: Cosmos DB sets unique keys only when a container is made.
  `ensureIndex` creates nothing: every path is indexed by default.
- A counter is a document `{ value }`, added to by a patch (`incr`), so it is atomic. `patch`
  replaces the document under the ETag it read.
- Tests: the SQL and the ids are checked as text (`test/sql.test.ts`); the shared suite runs only
  when `COSMOS_ENDPOINT` (with `COSMOS_KEY` and `COSMOS_DATABASE`) names an account or the
  emulator, which is too heavy for the usual local Docker host. It has not run yet.

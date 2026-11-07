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
CosmosStore.create('main').attach(); // COSMOS_ENDPOINT, COSMOS_KEY, COSMOS_DATABASE, COSMOS_CONTAINER
CosmosStore.create('archive').cosmos({ endpoint, aadCredentials, database: 'archive' }).attach();
// Keys `{tenant}::{id}`: one partition per tenant, so a tenant's writes share a transaction.
CosmosStore.create('sales')
  .partitioner((collection, key) => key.split('::')[0] ?? key)
  .attach();
```

- `.cosmos({ ... })` takes the SDK's client options as well (`key`, or `aadCredentials` for Entra
  ID). `CosmosConfig` (`COSMOS_*`) is read when the code gives no endpoint or no database; the key
  is a secret.
- Every collection of a store lives in one container (`container` of `.cosmos(...)`,
  `COSMOS_CONTAINER`, `documents` by default) partitioned by `/pk`. The setup's
  `.partitioner((collection, key) => string)` gives each document its partition key value, the
  same for a key every time; without one every document has `_`, one logical partition of at
  most 20 GB. `collection.ensureCollection()` creates the database and the container
  (`ensureContainer()` is its old name); run it from a command, never on connect.
- An item is `{ id, pk, c: collection, k: key, v: body }`; the id is `{collection}:{key}` when
  Cosmos DB takes it (at most 255 characters, no `/ \ ? #`), otherwise `~` and its SHA-256.
  The CAS is the item's ETag.
- Every condition runs in Cosmos DB's SQL, with the semantics of the base: paths in bracket form
  never step into arrays, values of another type never match (Cosmos DB compares them as
  undefined, so the `not-` operators check the type themselves), `any` is an `EXISTS` subquery.
- Cosmos DB sorts by one path without a composite index and leaves out items that lack it, so it
  sorts by one path that a condition has; other sorts, and every `aggregate` (Cosmos DB has no
  HAVING), run on the scan path of the base, within the store's scan limit.
- Transactions (`hasTransactions: true`) are transactional batches: they may span collections,
  but only documents of one partition key value (otherwise
  `leyyo.document.cosmos.cross-partition`), at most 100 documents and 2 MB
  (`leyyo.document.cosmos.transaction-too-large`). Inserts fail when the key exists, replaces
  and removes go under the ETag read, and a document read and not written is checked under its
  ETag by a patch that leaves the body as it is but changes the ETag. A document missing when
  read is not checked. See `docs/design.md` section 3.
- No unique indexes: Cosmos DB sets unique keys only when a container is made.
  `ensureIndex` creates nothing: every path is indexed by default.
- A counter is a document `{ value }`, added to by a patch (`incr`), so it is atomic. `patch`
  replaces the document under the ETag it read.
- Tests: the SQL and the ids are checked as text (`test/sql.test.ts`); the shared suite and the
  partition tests run when `COSMOS_ENDPOINT` (with `COSMOS_KEY` and `COSMOS_DATABASE`) names an
  account or the emulator. They pass on the Linux emulator
  (`mcr.microsoft.com/cosmosdb/linux/azure-cosmos-emulator:vnext-preview`, HTTP on 8081, its
  well-known key); not yet on a real account.

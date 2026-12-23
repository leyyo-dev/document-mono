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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 monorepo

🟦 typescript

🟥 x-monorepo

# @leyyo/document-mono

Document stores of the Leyyo platform for Node.js: the document base and its drivers. A store is
named, opens on its first call (at bootstrap when it is eager) and closes at shutdown; its
collections read and write by key with CAS
checks, run queries written as an AST (the operators of the `pag` rule), counters, indexes and
transactions. Each workspace versions on its own.

| Workspace | Folder                 | Package                     | What it is                                                         |
| --------- | ---------------------- | --------------------------- | ------------------------------------------------------------------ |
| base      | `workspaces/base`      | `@leyyo/document`           | the document base and a memory store                               |
| testing   | `workspaces/testing`   | `@leyyo/document-testing`   | the shared driver tests, on Vitest; a dev dependency of tests only |
| couchbase | `workspaces/couchbase` | `@leyyo/document-couchbase` | the Couchbase driver: KV, SQL++ and transactions                   |
| mongodb   | `workspaces/mongodb`   | `@leyyo/document-mongodb`   | the MongoDB driver: filters, aggregations, transactions            |
| firestore | `workspaces/firestore` | `@leyyo/document-firestore` | the Firestore driver: native filters, the rest scanned             |
| dynamodb  | `workspaces/dynamodb`  | `@leyyo/document-dynamodb`  | the DynamoDB driver: index queries, filtered scans, transactions   |
| cosmos    | `workspaces/cosmos`    | `@leyyo/document-cosmos`    | the Azure Cosmos DB (NoSQL API) driver                             |
| couchdb   | `workspaces/couchdb`   | `@leyyo/document-couchdb`   | the Apache CouchDB driver: Mango queries, the rest scanned         |
| migrate   | `workspaces/migrate`   | `@leyyo/document-migrate`   | migrations and seeds of the stores, on `@leyyo/migrate`            |

## Commands

| Command                    | What it does                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `npm run check`            | typecheck, lint, format check, knip and the tests                                                                                                                                                |
| `npm run build`            | builds every workspace into its `dist/`                                                                                                                                                          |
| `npm test`                 | runs the tests; the driver suites run only when `DOCUMENT_COUCHBASE_URL` / `DOCUMENT_MONGODB_URL` / `FIRESTORE_EMULATOR_HOST` / `DOCUMENT_DYNAMODB_ENDPOINT` / `DOCUMENT_COSMOS_ENDPOINT` is set |
| `npm run test:dist`        | runs the tests against the built `dist/` output                                                                                                                                                  |
| `npm run fix`              | formats and fixes lint problems                                                                                                                                                                  |
| `leyyo commit "<message>"` | commits everything, raising the version of every workspace when needed                                                                                                                           |
| `leyyo publish`            | pushes, tests, builds and publishes every workspace the registry lacks                                                                                                                           |

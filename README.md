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

_Common interfaces and adapters for document databases._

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

| Workspace                                                                              | Package                                                                                | What it is                                                         |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [base](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/base)           | [`@leyyo/document`](https://www.npmjs.com/package/@leyyo/document)                     | the document base and a memory store                               |
| [testing](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/testing)     | [`@leyyo/document-testing`](https://www.npmjs.com/package/@leyyo/document-testing)     | the shared driver tests, on Vitest; a dev dependency of tests only |
| [couchbase](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/couchbase) | [`@leyyo/document-couchbase`](https://www.npmjs.com/package/@leyyo/document-couchbase) | the Couchbase driver: KV, SQL++ and transactions                   |
| [mongodb](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/mongodb)     | [`@leyyo/document-mongodb`](https://www.npmjs.com/package/@leyyo/document-mongodb)     | the MongoDB driver: filters, aggregations, transactions            |
| [firestore](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/firestore) | [`@leyyo/document-firestore`](https://www.npmjs.com/package/@leyyo/document-firestore) | the Firestore driver: native filters, the rest scanned             |
| [dynamodb](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/dynamodb)   | [`@leyyo/document-dynamodb`](https://www.npmjs.com/package/@leyyo/document-dynamodb)   | the DynamoDB driver: index queries, filtered scans, transactions   |
| [cosmos](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/cosmos)       | [`@leyyo/document-cosmos`](https://www.npmjs.com/package/@leyyo/document-cosmos)       | the Azure Cosmos DB (NoSQL API) driver                             |
| [couchdb](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/couchdb)     | [`@leyyo/document-couchdb`](https://www.npmjs.com/package/@leyyo/document-couchdb)     | the Apache CouchDB driver: Mango queries, the rest scanned         |
| [migrate](https://github.com/leyyo-dev/document-mono/tree/main/workspaces/migrate)     | [`@leyyo/document-migrate`](https://www.npmjs.com/package/@leyyo/document-migrate)     | migrations and seeds of the stores, on `@leyyo/migrate`            |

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

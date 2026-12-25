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

                                        ░██              ░██░██
                                        ░██              ░██░██
 ░███████  ░███████ ░██    ░██ ░███████ ░████████  ░████████░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██░██    ░██
░██       ░██    ░██░██    ░██░██       ░██    ░██░██    ░██░██    ░██
░██    ░██░██    ░██░██   ░███░██    ░██░██    ░██░██   ░███░███   ░██
 ░███████  ░███████  ░█████░██ ░███████ ░██    ░██ ░█████░██░██░█████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 couchdb
🟩 experimental
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

Runtime: Node.js only (nano).

# @leyyo/document-couchdb

The Apache CouchDB 3 driver of the Leyyo document store, through Apache's `nano` (the official
client: no dependencies, on Node's own `fetch`). It is the only package that installs `nano`;
applications import it from `@leyyo/document-couchdb/sdk`. The main entry does not re-export it:
importing the driver loads no client, and the driver loads it when a store opens.

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-couchdb
```

```ts
import { DOCUMENT_COUCHDB_CONFIG, DocumentCouchdb } from '@leyyo/document-couchdb';

DocumentCouchdb.configure(DOCUMENT_COUCHDB_CONFIG); // DOCUMENT_COUCHDB_*
DocumentCouchdb.create('archive')
  .configure({ url: 'https://couch.internal:6984', username, password, database: 'archive' })
  .native({ headers: { 'User-Agent': 'orders' } }) // nano's own configuration
  .attach();
```

A store opens on its first call (see "When a store opens" of `@leyyo/document`): it loads `nano`
and asks the server for `GET /`; a server that does not answer is `DocumentUnavailableError`.
`DOCUMENT_COUCHDB_EAGER=true` (or `eager: true`) opens it at bootstrap, and `DOCUMENT_EAGER` wins
over both. `.native` before the open throws `leyyo.document.not-open`.

- `DocumentCouchdbConfig` reads `DOCUMENT_COUCHDB_URL`, `_USERNAME`, `_PASSWORD` (a secret),
  `_DATABASE`, `_SCAN_LIMIT` and `_REQUEST_TIMEOUT_MS`; `nano` reads no variable of its own.
  `.native(...)` takes `nano`'s configuration without the url (an undici `Dispatcher` in
  `agentOptions` for the pool or TLS, headers, a `log` function).
- The user and the password go as `Authorization: Basic` with every request. A url with
  `user:password@` in it is `leyyo.document.couchdb.credentials-in-url`: the url goes into errors,
  logs and the health output.
- Every collection of a store lives in one database (`database`, lowercase, as CouchDB takes it;
  otherwise `leyyo.document.couchdb.invalid-database` at open). A document is
  `{ _id: "{collection}:{key}", _rev, c: collection, k: key, v: body }`: the id never starts with
  `_` (CouchDB keeps `_design/` and `_local/` for itself), and the body sits under `v`, since
  CouchDB refuses fields of its own starting with `_` at the top. Every key goes, also `_design`,
  `a/b?c#d` or unicode (document-t250). The CAS is `_rev`.
- `collection.ensureCollection()` creates the database (when missing) and the Mango index on `c`;
  run it from a command, never on connect. `ensureIndex` makes a Mango index on `c` and the
  index's paths; its `where` is dropped (CouchDB uses a partial index only when a query names it)
  and a list index makes nothing.
- Conditions run in Mango (`POST /{db}/_find`) with the semantics of the base: `eq`, `in` and
  their `not-` compare whole values (`$in` and `$nin` would take a list that holds a value for the
  value), number ranges keep to numbers, `starts`, `ends`, `contains` and their `not-` are escaped
  `$regex` literals, the list operators use `$all` and `$size`, `any` is `$elemMatch`. String
  ranges, `matches`, object `exists` and an `any` with `undefined` run on the scan path of the
  base, within the store's scan limit.
- Strings are equal as CouchDB's ICU collation says: canonically equivalent texts (`é` as one code
  point, or as `e` and a combining accent) are equal in Mango, unlike in the base.
- What CouchDB cannot do:
  - no transactions (`hasTransactions: false`, design D6): one document is written atomically,
    never several;
  - no unique indexes (`hasUniqueIndexes: false`);
  - no native sort: Mango sorts strings by ICU collation (`'a' < 'B'`), leaves out the documents
    that lack the sort path and needs an index per sort, so every `orderBy` runs on the scan path
    of the base (document-t251);
  - keyset pages (`after`) run on that scan path too: the base compares the place before the
    window. Mango's `bookmark` is a place in one result set, not in an order, so it is no place
    (document-t324);
  - no groups: `aggregate` runs on the scan path of the base;
  - no count: `count` pages through the matching ids (1000 at a time), without the scan limit.
- Mango indexes are brought up to date when they are read, so every query sees every write.
- Writes under a CAS (`replace` with `cas`, `patch`, `remove`) go with that `_rev`; a 409 is
  `DocumentChangedError`, or `DocumentMissingError` when the document is gone. `upsert`,
  `replace` without a CAS and `incr` read the `_rev` and retry when another write got in between
  (10 times, 50 for a counter, then `DocumentConflictError`); concurrent counters lose no step
  (document-t252).
- `getMany` reads its keys through `_all_docs`, 500 a request.
- `DOCUMENT_COUCHDB_REQUEST_TIMEOUT_MS` (`requestTimeoutMs`, 60000 by default; `0` waits without a
  limit) is the longest wait for one request (the leyyo `dsr.10.3` rule): a request that runs out
  of it is aborted and is `DocumentTimeoutError`, with `isAmbiguous: true` for a write.
- Errors: 401 and 403 are `DocumentAuthenticationError`, 408 `DocumentTimeoutError`, 429 and 503
  `DocumentQuotaError`, 409 `DocumentConflictError`, a request that never reached the server
  `DocumentUnavailableError`; each carries `connection`, `driver`, `op` and CouchDB's own `reason`
  (`conflict`, `unauthorized`, ...). Other answers become `DocumentStoreError`.
- **Behaviour change (2026-12-25): refused credentials fail the open at once** with
  `DocumentAuthenticationError` (it was `DocumentUnavailableError`, tried 6 times), and are not
  sent again for 2 minutes: CouchDB locks an account after 5 refusals in 5 minutes. Meanwhile every
  open fails with the same error (document-t363, document-t369).
- Tests: the Mango selectors are checked as text (`test/mango.test.ts`); the shared suite runs
  when `DOCUMENT_COUCHDB_URL` (with `DOCUMENT_COUCHDB_USERNAME` and `DOCUMENT_COUCHDB_PASSWORD`)
  names a server; each store of it uses a database of its own (`leyyo_test_<store>`, or
  `DOCUMENT_COUCHDB_DATABASE` and the store's name), dropped afterwards. It passes on CouchDB 3.5
  (`ly-couchdb` of the leyyo catalog, `DOCUMENT_COUCHDB_URL=http://127.0.0.1:35984`).

**Transport:** off loopback the store goes with TLS, through the transport policy of `@leyyo/core`
(`transportPolicy`): an `http://` url is refused at attach (or when the config is read, at start)
with `leyyo.core.transport.refused`. On loopback (`localhost`, `127.0.0.1`, `::1`) nothing
changes. Only when something else protects the path (a service mesh doing mTLS, a server on a
closed network), give the store an exception with its reason,
`.configure({ ..., insecure: { reason: 'mTLS by the mesh' } })` or
`DOCUMENT_COUCHDB_INSECURE_REASON`, or trust the network of the deployment
(`TRANSPORT_TRUSTED_HOSTS`).

<!-- lists:start -->

## Environment variables

| Key                                   | Type                 | Default    | Secret | Aliases |
| ------------------------------------- | -------------------- | ---------- | ------ | ------- |
| `DOCUMENT_COUCHDB_URL`                | text                 | (required) |        |         |
| `DOCUMENT_COUCHDB_USERNAME`           | text \| undefined    | (optional) |        |         |
| `DOCUMENT_COUCHDB_PASSWORD`           | text \| undefined    | (optional) | secret |         |
| `DOCUMENT_COUCHDB_DATABASE`           | text                 | (required) |        |         |
| `DOCUMENT_COUCHDB_SCAN_LIMIT`         | integer \| undefined | (optional) |        |         |
| `DOCUMENT_COUCHDB_EAGER`              | boolean \| undefined | (optional) |        |         |
| `DOCUMENT_COUCHDB_REQUEST_TIMEOUT_MS` | integer              | `60000`    |        |         |
| `DOCUMENT_COUCHDB_INSECURE_REASON`    | text \| undefined    | (optional) |        |         |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                        | Message                                                                                  |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `leyyo.document.couchdb.credentials-in-url` | The url of the CouchDB store "\<name>" holds credentials                                 |
| `leyyo.document.couchdb.invalid-database`   | The database "\<database>" of the CouchDB store "\<name>" is not a CouchDB database name |
| `leyyo.document.couchdb.no-groups`          | CouchDB groups are run by the base                                                       |
| `leyyo.document.no-transactions`            | The document store "\<name>" (\<tech>) has no transactions                               |
| `leyyo.document.not-open`                   | The CouchDB client of the store "\<name>" exists once the store is connected             |

## Literals

The package defines no literals.

<!-- lists:end -->

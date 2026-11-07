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

       ░██                                                              ░██░██
       ░██                                                              ░██░██
 ░████████░██    ░██░████████  ░██████  ░█████████████  ░███████  ░████████░████████
░██    ░██░██    ░██░██    ░██      ░██ ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██    ░██░██    ░██░██    ░██ ░███████ ░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░███░██   ░███░██    ░██░██   ░██ ░██   ░██   ░██░██    ░██░██   ░███░███   ░██
 ░█████░██ ░█████░██░██    ░██ ░█████░██░██   ░██   ░██ ░███████  ░█████░██░██░█████
                 ░██
           ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 dynamodb
🟩 aws

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document-dynamodb

The Amazon DynamoDB driver of the Leyyo document store. It is the only package that installs the
DynamoDB SDK; applications import it from here
(`import { dynamodb, dynamodbDocument } from '@leyyo/document-dynamodb'`).

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-dynamodb
```

```ts
import { DOCUMENT_DYNAMODB_CONFIG, DocumentDynamodb } from '@leyyo/document-dynamodb';

DocumentDynamodb.create().configure(DOCUMENT_DYNAMODB_CONFIG).attach(); // DOCUMENT_DYNAMODB_*
DocumentDynamodb.create('archive')
  .configure({ region: 'eu-central-1', tablePrefix: 'archive_' })
  .native({ maxAttempts: 5 }) // the SDK's client config
  .attach();
```

- `DocumentDynamodbConfig` reads `DOCUMENT_DYNAMODB_REGION` (or `AWS_REGION`),
  `_ENDPOINT` (or `AWS_ENDPOINT_URL_DYNAMODB`, `AWS_ENDPOINT_URL`), `_TABLE_PREFIX` and
  `_SCAN_LIMIT`; every field is optional. Credentials come from the SDK's default chain or
  `.native({ credentials })`.
- A collection is a table `{tablePrefix}{name}`: the key is its partition key `pk`, the body is in
  `v` and the CAS in `cas`. `collection.ensureCollection()` creates it (on demand capacity) and waits
  until it is active; run it from a command, never on connect. `ensureTable()` is its old name.
- Every query is a scan with a filter. DynamoDB filters every operator except `ends`, `matches`
  (and their `not-`), `any` and an `in` of more than 100 values; those run on the scan path of the
  base. Its `<>` and `NOT` are true for a missing or null attribute, so the filters check the type
  first, and a comparison never matches another type.
- A scan has no order and no groups: a sorted query and every `aggregate` run on the scan path of
  the base, within the store's scan limit. `count` counts on the server, but still reads the whole
  table; an unsorted `find` stops reading at the end of its window.
- Every read is strongly consistent. `replace`, `patch` and `remove` are conditional writes; a
  counter is added to on the server.
- Transactions run on `BufferedTransaction`: one `TransactWriteItems` of the writes, each under
  the CAS it read, and a check of what was only read. At most 100 documents
  (`leyyo.document.dynamodb.transaction-too-large`).
- `ensureIndex` creates nothing: no secondary index speeds up a scan. Queries through a global
  secondary index are a later phase.
- An item is at most 400 KB.
- Tests: `DOCUMENT_DYNAMODB_ENDPOINT=http://127.0.0.1:8001 npm test` runs the shared suite on DynamoDB
  Local, in a table of its own, deleted at the end:

  ```bash
  docker run -d --name documentmono-dynamodb -p 58000:8000 amazon/dynamodb-local:latest -jar DynamoDBLocal.jar -inMemory -sharedDb
  ```

<!-- lists:start -->

## Environment variables

| Key                              | Type                 | Default    | Secret | Aliases                                         |
| -------------------------------- | -------------------- | ---------- | ------ | ----------------------------------------------- |
| `DOCUMENT_DYNAMODB_REGION`       | text \| undefined    | (optional) |        | `AWS_REGION`                                    |
| `DOCUMENT_DYNAMODB_ENDPOINT`     | text \| undefined    | (optional) |        | `AWS_ENDPOINT_URL_DYNAMODB`, `AWS_ENDPOINT_URL` |
| `DOCUMENT_DYNAMODB_TABLE_PREFIX` | text \| undefined    | (optional) |        |                                                 |
| `DOCUMENT_DYNAMODB_SCAN_LIMIT`   | integer \| undefined | (optional) |        |                                                 |

Read only when an instance is configured with the config of the driver (on demand); an instance named other than `main` reads the same keys with its name after the prefix.

## Errors

The package defines no error classes.

## Developer error codes

The codes of the `DeveloperError`s the package throws: a mistake in the code or its setup, never a runtime failure.

| Code                                            | Message                                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------- |
| `leyyo.document.dynamodb.no-groups`             | DynamoDB groups nothing; the base does                                          |
| `leyyo.document.dynamodb.transaction-too-large` | A DynamoDB transaction holds at most ${String(MAX_TRANSACTION_ITEMS)} documents |
| `leyyo.document.not-open`                       | The DynamoDB client exists once the store is connected                          |

## Literals

The package defines no literals.

<!-- lists:end -->

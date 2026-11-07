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

    ░████░██                             ░██
   ░██                                   ░██
░████████░██░██░████░███████  ░███████░████████░███████ ░██░████░███████
   ░██   ░██░███   ░██    ░██░██         ░██  ░██    ░██░███   ░██    ░██
   ░██   ░██░██    ░█████████ ░███████   ░██  ░██    ░██░██    ░█████████
   ░██   ░██░██    ░██              ░██  ░██  ░██    ░██░██    ░██
   ░██   ░██░██     ░███████  ░███████    ░████░███████ ░██     ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 firestore
🟩 firebase

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document-firestore

The Cloud Firestore (Native mode) driver of the Leyyo document store. It is the only package that
installs the Firestore SDK; applications import it from here
(`import { firestore } from '@leyyo/document-firestore'`).

```bash
npm install @leyyo/core @leyyo/document @leyyo/document-firestore
```

```ts
FirestoreStore.create('main').attach(); // FIRESTORE_PROJECT_ID, _DATABASE_ID, _EMULATOR_HOST
FirestoreStore.create('archive').firestore({ projectId, databaseId: 'archive' }).attach();
```

- `.firestore({ ... })` takes the SDK's settings as well. `FirestoreConfig` (`FIRESTORE_*`) is
  read only when the code gives no `projectId`. Credentials come from Application Default
  Credentials or the settings (`keyFilename`, `credentials`).
- A collection is a root collection, a key a document id, the CAS the document's update time.
  Firestore takes no `/`, `.`, `..` or `__x__` as an id: such keys (and `%`) are escaped, and come
  back as they were.
- Firestore answers equality, ranges of one type, `!=` and `not-in` (which skip null and missing
  fields, as the base does), `in` (up to 30 values), `includes` and `intersects` through
  `array-contains(-any)`, `empty-array`, and `starts` as a range. The rest (`ends`, `contains`,
  `matches`, `not-starts`, `not-between`, `undefined`, `not-undefined`, `any`, object keys, a second
  `in` or `array-contains`, ...) runs on the scan path of the base, within the store's scan limit.
- Firestore sorts only by paths a native condition has (it leaves out documents without the
  field); other sorts run on the scan path too. It counts natively, and groups natively only the
  whole collection with `count` and `avg`: its `sum` gives 0 where the base gives null.
- `replace` and `patch` write under the update time they read, so a write in between is never
  lost; a counter is changed in a transaction.
- Transactions run on `BufferedTransaction`: Firestore takes every read before the first write.
  Firestore checks what was read and runs the work again on contention.
- `ensureIndex` creates a composite index (all fields ascending) through the Firestore Admin API;
  one field needs none, the emulator none at all. Firestore has no partial indexes, so `where` is
  left out. The index builds after the call returns. Not run against production yet.
- Firestore keeps no arrays inside arrays and nests at most 20 levels; a document is at most
  1 MiB.
- Tests: `FIRESTORE_EMULATOR_HOST=127.0.0.1:58180 npm test` runs the shared suite on the
  emulator:

  ```bash
  docker run -d --name documentmono-firestore -p 58180:8080 gcr.io/google.com/cloudsdktool/google-cloud-cli:emulators gcloud emulators firestore start --host-port=0.0.0.0:8080
  ```

  On a busy Docker host the emulator stalls now and then (single calls of seconds to minutes),
  and tests time out; run them again.

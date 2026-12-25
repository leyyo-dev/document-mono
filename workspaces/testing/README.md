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

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/document-testing

The shared tests of the document packages, on Vitest: every package built on `@leyyo/document` runs
them from its own test file against its own connection, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/document-testing
```

```ts
import { documentSuite, documentUniqueSuite } from '@leyyo/document-testing';

documentSuite(2, async (name) => ({ collection, dispose }));
documentUniqueSuite(2, 5, create);
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/document/testing`.

## Exports

- `documentSuite`: the behaviour every document driver must have, on a queryable collection; it closes the store at the end, after `dispose`.
- `documentUniqueSuite`: unique indexes, after `documentSuite` on a collection of its own: a store with `hasUniqueIndexes` enforces them, one without refuses them.
- `documentFailureSuite`: every call of a driver whose library fails, without a server: no message or param is left unfilled (`{{op}}`), and the params name the connection, the driver and the call (document-t375).

Types:

- `DocumentFailures`: the errors the library may fail with, for the calls of the store (`store`) and of a document (`document`).
- `DocumentFailureFactory`: makes the store on the library that fails.
- `DocumentFailureAnswer`: what the library answers where a call must go on past it.
- `DocumentSuiteFactory`: opens the store and gives an empty collection whose name is unique per call.
- `DocumentSuiteTarget`: an empty, queryable collection, with how to remove it afterwards.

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

                                ░██
                                ░██
░████████  ░███████  ░███████░████████░████████░██░████░███████  ░███████
░██    ░██░██    ░██░██         ░██  ░██    ░██░███   ░██    ░██░██
░██    ░██░██    ░██ ░███████   ░██  ░██    ░██░██    ░█████████ ░███████
░███   ░██░██    ░██       ░██  ░██  ░██   ░███░██    ░██              ░██
░██░█████  ░███████  ░███████    ░████░█████░██░██     ░███████  ░███████
░██                                         ░██
░██                                   ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 document
🟩 postgres
🟩 jsonb

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

# @leyyo/document-postgres

The PostgreSQL driver of the Leyyo document store, for services that have PostgreSQL and no
document database. It runs on a database of `@leyyo/sql-postgres` (its pg pool and settings) and
installs no library of its own.

```bash
npm install @leyyo/core @leyyo/document @leyyo/sql @leyyo/sql-postgres @leyyo/document-postgres
```

```ts
PostgresDatabase.create('main').sql({ host, database, user, password }).attach();
PostgresStore.create().database('main').attach(); // the tables in `public`
PostgresStore.create('archive').database(MAIN_DB).schema('archive').attach(); // a DI token
```

- A collection is a table `(key text PRIMARY KEY, value jsonb NOT NULL, cas text NOT NULL)` in
  the store's schema. `collection.ensureTable()` creates it; run it from a command, like
  `ensureIndex`, never on connect.
- The store opens its database when it is not open and never closes it; the database closes with
  its own host.
- Conditions compile to SQL over `jsonb` with the semantics of the base: paths (`#>`) never step
  into arrays, values of another type never match, strings compare by code point
  (`COLLATE "C"`). Values are parameters; an index definition, which takes none, writes them as
  quoted literals.
- `ensureIndex` creates an expression index on the paths (`(value #> '{a,b}')`), partial when it
  has conditions. `eq`, `in` and `null` use such an index; the other conditions are checked row by
  row.
- A unique index is `CREATE UNIQUE INDEX` on the same expressions, partial with its conditions. A
  missing field is NULL there and never conflicts; a JSON `null` does. A duplicate fails with
  `DocumentExistsError` and the index's name (the constraint of the error).
- `patch` reads the row locked (`FOR UPDATE`), applies the patch and writes it back in one
  transaction. A counter is a document `{ value }`, added to in one statement.
- Transactions run on one client of the pool, at the database's isolation level (read committed
  by default); a transaction locks the rows it reads.
- Sorting follows `jsonb`: missing first ascending, then `null`, strings (by the database
  collation), numbers, booleans, arrays, objects.
- Tests: `POSTGRES_URL=postgres://user:password@host:5432/leyyo_test npm test` runs the shared
  suite in a table of its own, dropped at the end.

# Workspaces

Drivers planned, in order. Each one stores JSON documents by key and answers the query AST of
`@leyyo/document`; what it cannot do it says in `DocumentCapabilities`.

- @leyyo/document-couchbase # done
- @leyyo/document-mongodb # done; also AWS DocumentDB, Azure Cosmos DB (MongoDB API), FerretDB
- @leyyo/document-firestore # done; Google Firebase
- @leyyo/document-cosmos # done; Azure Cosmos DB, NoSQL API; no transactions; the suite not run yet
- @leyyo/document-dynamodb # done; AWS; queries on global secondary indexes, filtered scans for the rest
- @leyyo/document-couchdb # done; Apache CouchDB 3, through nano; no transactions

Not planned: relational databases (PostgreSQL, MySQL, MSSQL, Oracle) are not document stores; they
are adapters of leyyo/entity-mono on `@leyyo/sql-*` (`docs/design.md` section 2). Wide-column and key-value stores (RocksDB, ScyllaDB, AWS Keyspaces, Bigtable, Aliyun
Tablestore, YDB) do not fit the query model; embedded and browser stores (NeDB, LowDB, RxDB,
PouchDB) are covered by the memory store of `@leyyo/document/testing` or by CouchDB; Oracle NoSQL
only when a project needs it.

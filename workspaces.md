# Workspaces

Drivers planned, in order. Each one stores JSON documents by key and answers the query AST of
`@leyyo/document`; what it cannot do it says in `DocumentCapabilities`.

- @leyyo/document-couchbase # done
- @leyyo/document-mongodb # done; also AWS DocumentDB, Azure Cosmos DB (MongoDB API), FerretDB
- @leyyo/document-postgres # done; JSONB, on @leyyo/sql-postgres
- @leyyo/document-firestore # done; Google Firebase
- @leyyo/document-cosmos # Azure Cosmos DB, NoSQL API
- @leyyo/document-dynamodb # done; AWS, filtered scans
- @leyyo/document-couchdb # server side, through nano
- @leyyo/document-mysql, -mssql, -oracle, -sqlite # later; on @leyyo/sql-*, the table layout of document-postgres (docs/design.md section 2)

Not planned: wide-column and key-value stores (RocksDB, ScyllaDB, AWS Keyspaces, Bigtable, Aliyun
Tablestore, YDB) do not fit the query model; embedded and browser stores (NeDB, LowDB, RxDB,
PouchDB) are covered by the memory store of `@leyyo/document/testing` or by CouchDB; Oracle NoSQL
only when a project needs it.

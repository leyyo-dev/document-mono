# Changelog

## 2.0.60 (2026-12-29)

docs: the request scope of a connection is reserved and refused today

## 2.0.59 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.58 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.57 (2026-12-25)

document: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.56 (2026-12-25)

document: open, close and transactions hold when they meet; leases, indexes and time limits

## 2.0.55 (2026-12-24)

document: a path through `__proto__` is refused in a select, a condition and a patch (document-t357, document-t358)

## 2.0.53 (2026-12-24)

dynamodb: a new table is made with its indexes, one made again after a deletion waits for its fill (document-t352, document-t353)

## 2.0.52 (2026-12-24)

indexes: isDescending, so Couchbase reads a page from the newest on from the index (document-t350, document-t351)

## 2.0.51 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.50 (2026-12-24)

ensureIndexes: several indexes at once where the store takes that, as DynamoDB does (document-t345)

## 2.0.49 (2026-12-24)

ensureIndex of MongoDB and Couchbase ends a plain or partial index with the key (record-60)

## 2.0.48 (2026-12-24)

the key ends an ordered find in the direction of the last order term in every document store (record-60)

## 2.0.47 (2026-12-23)

keyset pages: after on DocumentQuery, native on MongoDB, Couchbase, Firestore and Cosmos DB (record-60)

## 2.0.46 (2026-12-23)

group pages end their order with the group keys; Firestore writes its implicit order out; the record key ends every ordered find (record-60)

## 2.0.45 (2026-12-23)

the host uses the core's attach watch (record-39)

## 2.0.44 (2026-12-23)

document: Cosmos emulator's 500 for a taken key is DocumentExistsError; a Couchbase transaction read carries its CAS (document-312, record-53)

## 2.0.43 (2026-12-23)

document: a source attached after the host's bootstrap is opened, checked and closed by the host (record-39)

## 2.0.42 (2026-12-18)

Move the pool onto core's dataSourcePools (common-1980)

## 2.0.41 (2026-12-17)

Lazy part of the data-source contract suite (test-153)

## 2.0.40 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 2.0.39 (2026-12-16)

Host starts its connections with connections.startAll (llm-12)

## 2.0.38 (2026-12-14)

Name the external standards the code follows with @see tags (common-155)

## 2.0.37 (2026-12-11)

document: pass the abort of a shared first open to the drivers

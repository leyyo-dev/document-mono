# Changelog

## 2.0.35 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.34 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.33 (2026-12-25)

document: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.32 (2026-12-25)

document: open, close and transactions hold when they meet; leases, indexes and time limits

## 2.0.31 (2026-12-24)

dynamodb: a new table is made with its indexes, one made again after a deletion waits for its fill (document-t352, document-t353)

## 2.0.30 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.29 (2026-12-24)

ensureIndexes: several indexes at once where the store takes that, as DynamoDB does (document-t345)

## 2.0.28 (2026-12-24)

DynamoDB: the settle waits of new indexes overlap and one scan fills them (4 indexes 261 -> 68 s); the warning of a late source is logged (common-2070)

## 2.0.27 (2026-12-23)

tests: the suite passes against the built packages (test:dist)

## 2.0.26 (2026-12-23)

keyset pages: after on DocumentQuery, native on MongoDB, Couchbase, Firestore and Cosmos DB (record-60)

## 2.0.25 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.24 (2026-12-23)

document-dynamodb: a new index is filled after every writer has refreshed, in parallel segments; env keys for the index settings (document-292)

## 2.0.23 (2026-12-23)

document-dynamodb: ensureIndex creates a global secondary index and reads use Query through it when a condition names its key (document-5)

## 2.0.22 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 2.0.21 (2026-12-11)

document: pass the abort of a shared first open to the drivers

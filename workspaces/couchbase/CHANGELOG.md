# Changelog

## 2.0.39 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.38 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.37 (2026-12-25)

document: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.36 (2026-12-25)

document: open, close and transactions hold when they meet; leases, indexes and time limits

## 2.0.35 (2026-12-24)

Say a document lost to another write in a Couchbase transaction as DocumentChangedError

## 2.0.34 (2026-12-24)

indexes: isDescending, so Couchbase reads a page from the newest on from the index (document-t350, document-t351)

## 2.0.33 (2026-12-24)

READMEs: the lists of environment keys, errors, codes and literals written by leyyo-build lists and checked with the others (broker-11)

## 2.0.32 (2026-12-24)

ensureIndex of MongoDB and Couchbase ends a plain or partial index with the key (record-60)

## 2.0.31 (2026-12-24)

the key ends an ordered find in the direction of the last order term in every document store (record-60)

## 2.0.30 (2026-12-23)

tests: the suite passes against the built packages (test:dist)

## 2.0.29 (2026-12-23)

ranges raised

## 2.0.28 (2026-12-23)

keyset pages: after on DocumentQuery, native on MongoDB, Couchbase, Firestore and Cosmos DB (record-60)

## 2.0.27 (2026-12-23)

group pages end their order with the group keys; Firestore writes its implicit order out; the record key ends every ordered find (record-60)

## 2.0.26 (2026-12-23)

document: Cosmos emulator's 500 for a taken key is DocumentExistsError; a Couchbase transaction read carries its CAS (document-312, record-53)

## 2.0.25 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.24 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 2.0.23 (2026-12-14)

Mark the Node.js-only packages: the node-only keyword and the runtime line of the README (key.1.8)

## 2.0.22 (2026-12-14)

Add the since records of the config keys

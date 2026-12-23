# Changelog

## 2.0.26 (2026-12-23)

ranges raised

## 2.0.25 (2026-12-23)

keyset pages: after on DocumentQuery, native on MongoDB, Couchbase, Firestore and Cosmos DB (record-60)

## 2.0.24 (2026-12-23)

document: Cosmos emulator's 500 for a taken key is DocumentExistsError; a Couchbase transaction read carries its CAS (document-312, record-53)

## 2.0.23 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 2.0.22 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 2.0.21 (2026-12-11)

document: pass the abort of a shared first open to the drivers

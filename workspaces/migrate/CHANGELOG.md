# Changelog

## 2.0.25 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 2.0.24 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 2.0.23 (2026-12-25)

document: a connection another area builds for itself is not built again by the pool when that build failed

## 2.0.22 (2026-12-25)

document: open, close and transactions hold when they meet; leases, indexes and time limits

## 2.0.21 (2026-12-24)

migrate: the history is made under the lock, so a missing lock store is found at start also while an optional source is down (document-t349, widecolumn-t203)

## 2.0.20 (2026-12-24)

migrate: an optional source that is down at start stops nothing, its steps run on its return

## 2.0.19 (2026-12-24)

document-migrate: the steps of the start run through createStartRuns of @leyyo/migrate; the late warning names the store as connection (record-39)

## 2.0.18 (2026-12-24)

DynamoDB: the settle waits of new indexes overlap and one scan fills them (4 indexes 261 -> 68 s); the warning of a late source is logged (common-2070)

## 2.0.17 (2026-12-23)

migrate hosts warn once for a source attached after the start (record-39)

## 2.0.16 (2026-12-23)

a Kysely or knex instance attached late resolves; a source attached in a hook gets its migrations and seeds in that start (record-39)

## 2.0.15 (2026-12-18)

document-migrate: check the history at start where migrations don't run (migrate-29)

## 2.0.14 (2026-12-11)

document: pass the abort of a shared first open to the drivers

## 2.0.13 (2026-12-07)

Depend on the stable lock 2.0

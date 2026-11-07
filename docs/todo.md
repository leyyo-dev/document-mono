# Later phases

- **Array element paths**: conditions on fields of objects inside arrays (`tags[].id`), for
  portions held in arrays.
- **Projections**: `select` of some fields in `find`, instead of whole documents.
- **Collection command**: creating collections and indexes from a command (with leyyo/cli-mono);
  today collections must exist.
- **More drivers**: the rest of `workspaces.md`; the base of `docs/design.md` section 1
  is built, Firestore, DynamoDB and Cosmos DB done; CouchDB only
  when a project needs one (`docs/design.md` D6).
- **Cosmos DB against an account**: the shared suite of `@leyyo/document-cosmos` has run only as
  text checks of its SQL; run it with `COSMOS_ENDPOINT` once an account (or a lighter host for the
  emulator) is at hand.
- **DynamoDB through indexes**: queries on a global secondary index (`Query` instead of `Scan`) when
  a condition names its key; `ensureIndex` creates nothing until then.

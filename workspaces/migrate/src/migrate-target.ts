import {
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  type DocumentBase,
  type DocumentCollection,
} from '@leyyo/document';
import {
  migrateLease,
  type LeaseStore,
  type MigrateHistoryRow,
  type MigrateKind,
  type MigrateSession,
  type MigrateStep,
  type MigrateTarget,
} from '@leyyo/migrate';

/** The collection of the history and of the lease, in every store. */
export const DOCUMENT_MIGRATE_COLLECTION = 'leyyo_migrations';
/** The key of the lease document in the history collection. */
const LEASE_KEY = 'lease';
/** The kinds of steps, as the keys of their history documents start. */
const KINDS: readonly MigrateKind[] = ['migration', 'seed'];

/**
 * The lease of a store's migrations: one document of the history collection, taken with an insert
 * (which fails when the key is taken) and moved on with a replace guarded by its CAS, so two
 * processes never both hold it. Its time is the clock of the process that wrote it.
 */
class DocumentLeaseStore implements LeaseStore {
  constructor(private readonly _collection: DocumentCollection) {}

  async take(owner: string, until: number): Promise<boolean> {
    try {
      await this._collection.insert(LEASE_KEY, { owner, until });
      return true;
    } catch (e) {
      if (!(e instanceof DocumentExistsError)) {
        throw e;
      }
    }
    const found = await this._collection.get(LEASE_KEY);
    if (found === undefined || Number(found.value['until']) > Date.now()) {
      // Given up just now (the next poll inserts it), or still held.
      return false;
    }
    return this._replace(found.cas, { owner, until });
  }

  async renew(owner: string, until: number): Promise<boolean> {
    const found = await this._collection.get(LEASE_KEY);
    if (found?.value['owner'] !== owner) {
      return false;
    }
    return this._replace(found.cas, { owner, until });
  }

  async release(owner: string): Promise<void> {
    const found = await this._collection.get(LEASE_KEY);
    if (found?.value['owner'] !== owner) {
      return;
    }
    try {
      await this._collection.remove(LEASE_KEY, found.cas === undefined ? {} : { cas: found.cas });
    } catch (e) {
      if (!(e instanceof DocumentChangedError || e instanceof DocumentMissingError)) {
        throw e;
      }
    }
  }

  /** Writes the lease when its document is still the one read; `false` when another wrote it. */
  private async _replace(
    cas: string | undefined,
    value: { readonly owner: string; readonly until: number },
  ): Promise<boolean> {
    try {
      await this._collection.replace(LEASE_KEY, value, cas === undefined ? {} : { cas });
      return true;
    } catch (e) {
      if (e instanceof DocumentChangedError || e instanceof DocumentMissingError) {
        return false;
      }
      throw e;
    }
  }
}

/**
 * The migrations of one document store: the history in its `leyyo_migrations` collection (a
 * document per step, `migration:3`), the lock a lease document there (`migrateLease` of
 * `@leyyo/migrate`), and the steps in code run on the store. Stores have no transactions across
 * collections and indexes, so a failing step may leave part of its work done (and not recorded):
 * a step is written to run again (`ensureIndex`, `ensureCollection` and an upsert by key do).
 */
export class DocumentMigrateTarget implements MigrateTarget<DocumentBase> {
  readonly area = 'document';
  readonly tech: string;
  readonly name: string;

  constructor(private readonly _store: DocumentBase) {
    this.tech = _store.tech;
    this.name = _store.name;
  }

  /** Holds the lock of the connection while `work` runs, with the history created when it is missing. */
  async locked<T>(work: (session: MigrateSession<DocumentBase>) => Promise<T>): Promise<T> {
    const collection = this._store.collection(DOCUMENT_MIGRATE_COLLECTION);
    await collection.ensureCollection();
    return migrateLease.hold(
      new DocumentLeaseStore(collection),
      (held) =>
        work({
          applied: async (): Promise<readonly MigrateHistoryRow[]> => {
            const records = await collection.find({ isConsistent: true });
            return records.flatMap((r) => {
              const [kind, version] = r.key.split(':');
              if (!KINDS.includes(kind as MigrateKind) || version === undefined) {
                return [];
              }
              return [
                {
                  kind: kind as MigrateKind,
                  version: Number(version),
                  name: String(r.value['name']),
                  checksum: typeof r.value['checksum'] === 'string' ? r.value['checksum'] : null,
                },
              ];
            });
          },
          apply: async (step: MigrateStep<DocumentBase>): Promise<number> => {
            // Another process may hold the lease by now: no step runs without it.
            held.check();
            const startedAt = Date.now();
            await step.run?.(this._store);
            const durationMs = Date.now() - startedAt;
            await collection.upsert(`${step.kind}:${String(step.version)}`, {
              kind: step.kind,
              version: step.version,
              name: step.name,
              checksum: step.checksum ?? null,
              appliedAt: new Date(startedAt).toISOString(),
              durationMs,
            });
            return durationMs;
          },
        }),
      { connection: `${this.tech}/${this.name}` },
    );
  }
}

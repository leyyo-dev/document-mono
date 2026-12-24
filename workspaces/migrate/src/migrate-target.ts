import type { DocumentBase, DocumentCollection } from '@leyyo/document';
import {
  migrateLock,
  type MigrateHistoryRow,
  type MigrateKind,
  type MigrateSession,
  type MigrateStep,
  type MigrateTarget,
} from '@leyyo/migrate';

/** The collection of the history, in every store. */
export const DOCUMENT_MIGRATE_COLLECTION = 'leyyo_migrations';
/** The kinds of steps, as the keys of their history documents start. */
const KINDS: readonly MigrateKind[] = ['migration', 'seed'];

/**
 * The migrations of one document store: the history in its `leyyo_migrations` collection (a
 * document per step, `migration:3`), the lock `migrateLock` of `@leyyo/migrate` (on
 * `@leyyo/lock`, in the lock store the application attaches), and the steps in code run on the
 * store. Stores have no transactions across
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

  /**
   * The history without the lock, read from the store as it is: an empty list while the
   * collection is empty or missing on a store that answers a missing one with nothing (MongoDB,
   * Firestore); never creates it. A store that refuses to read a missing collection fails the read,
   * which the check at bootstrap logs at `debug`.
   */
  applied(): Promise<readonly MigrateHistoryRow[]> {
    return this._read(this._store.collection(DOCUMENT_MIGRATE_COLLECTION));
  }

  /**
   * Holds the lock of the connection while `work` runs, with the history created when it is missing.
   * @throws {DeveloperError} when the application attached no lock store (`LockRecords`, `LockCache` or `locks.attach`).
   */
  async locked<T>(work: (session: MigrateSession<DocumentBase>) => Promise<T>): Promise<T> {
    const collection = this._store.collection(DOCUMENT_MIGRATE_COLLECTION);
    return migrateLock.hold(
      async (held) => {
        // Under the lock, which is asked for first: a missing lock store is found at the start also
        // while an optional store is down.
        await collection.ensureCollection();
        return work({
          applied: () => this._read(collection),
          apply: async (step: MigrateStep<DocumentBase>): Promise<number> => {
            // Another process may hold the lock by now: no step runs without it.
            await held.check();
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
        });
      },
      { connection: `${this.tech}/${this.name}` },
    );
  }

  /** The rows of the history in `collection`. */
  private async _read(collection: DocumentCollection): Promise<readonly MigrateHistoryRow[]> {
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
  }
}

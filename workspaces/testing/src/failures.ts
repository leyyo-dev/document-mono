import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { BaseError } from '@leyyo/core';
import {
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
  documents,
  type DocumentCollection,
} from '@leyyo/document';

/** The errors of a library that fails, made anew for every call. */
export interface DocumentFailures {
  /** Those any call may meet: the store is away, slow, busy, refuses the credentials. */
  readonly store: readonly Error[];
  /** Those only a call of one document meets: its key is taken, its version is an older one. */
  readonly document?: readonly Error[];
}

/** Gives the collection of an open store whose library is `client`. */
export type DocumentFailureFactory = (client: unknown) => DocumentCollection;

/** What a failing client answers instead of failing: a value for a call, else `undefined`. */
export type DocumentFailureAnswer = (name: string, args: readonly unknown[]) => unknown;

/**
 * A stand-in of a library: every property is there and every call fails with `failure` once it is
 * awaited. A call that takes the work of a transaction runs the work first.
 */
function failingClient(failure: Error, answer: DocumentFailureAnswer): unknown {
  const make = (name: string, work?: () => Promise<unknown>): unknown =>
    new Proxy(() => undefined, {
      get: (_target, key) => {
        if (key === 'then') {
          return (resolve: (value: unknown) => void, reject: (e: unknown) => void): void => {
            void (work?.() ?? Promise.resolve())
              .then(() => Promise.reject(failure))
              .then(resolve, reject);
          };
        }
        if (key === 'catch') {
          return (handler: (e: unknown) => unknown): Promise<unknown> =>
            Promise.reject(failure).catch(handler);
        }
        if (key === Symbol.asyncIterator) {
          return () => ({ next: () => Promise.reject(failure) });
        }
        return typeof key === 'symbol' ? undefined : make(key);
      },
      apply: (_target, _self, args: unknown[]) => {
        const given = answer(name, args);
        if (given !== undefined) {
          return Promise.resolve(given);
        }
        const [first] = args;
        return typeof first === 'function' && /transaction|^run$/i.test(name)
          ? make('transaction', async () => {
              await (first as (tx: unknown) => Promise<unknown>)(make('tx'));
            })
          : make(name);
      },
    });
  return make('client');
}

/** The errors that are about one document and name it, not the store. */
const ABOUT_DOCUMENT = [
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  DocumentNotCounterError,
];

/** The calls that some drivers answer without their library. */
const MAY_PASS = new Set(['ensureCollection', 'ensureIndex']);

/** The calls that are not about one document. */
const OF_STORE = new Set([...MAY_PASS, 'getMany', 'find', 'count', 'ping']);

/** The calls of a collection and its store that reach the library. */
const CALLS: Readonly<Record<string, (c: DocumentCollection) => Promise<unknown>>> = {
  get: (c) => c.get('k1'),
  getMany: (c) => c.getMany(['k1', 'k2']),
  exists: (c) => c.exists('k1'),
  insert: (c) => c.insert('k1', { a: 1 }),
  replace: (c) => c.replace('k1', { a: 1 }),
  upsert: (c) => c.upsert('k1', { a: 1 }),
  patch: (c) => c.patch('k1', { set: { a: 1 } }),
  remove: (c) => c.remove('k1'),
  increment: (c) => c.increment('k1'),
  find: (c) => c.find({ where: [{ path: 'a', op: 'eq', values: [1] }] }),
  count: (c) => c.count([{ path: 'a', op: 'eq', values: [1] }]),
  ensureCollection: (c) => c.ensureCollection(),
  ensureIndex: (c) => c.ensureIndex({ name: 'ix_a', fields: ['a'] }),
  ping: (c) => c.store.ping(),
  'transaction get': (c) => c.store.transaction((tx) => tx.get(c, 'k1')),
  'transaction insert': (c) => c.store.transaction((tx) => tx.insert(c, 'k1', { a: 1 })),
};

/**
 * What every document driver must say when its library fails: every call ends with an error whose
 * message is filled (no `{{connection}}` left) and that names the store and the operation. It needs
 * no server: `failures` are errors of the library, `create` puts a client into an open store, and
 * `answer` gives what the client must answer to get as far as the failing call.
 */
export function documentFailureSuite(
  failures: () => DocumentFailures,
  create: DocumentFailureFactory,
  answer: DocumentFailureAnswer = () => undefined,
): void {
  describe('the errors of a failing library', () => {
    afterEach(() => {
      documents.$testReset();
    });

    test.each(Object.keys(CALLS))(
      '[document-t375] %s: the message is filled, and the store and the operation are named',
      async (name) => {
        const { store, document = [] } = failures();
        const all = [
          ...store,
          ...(OF_STORE.has(name) ? [] : document),
          new TypeError('something else'),
        ];
        for (const failure of all) {
          documents.$testReset();
          const collection = create(failingClient(failure, answer));
          if (name.startsWith('transaction') && !collection.store.capabilities.hasTransactions) {
            return;
          }
          const error: unknown = await CALLS[name]?.(collection).then(
            () => undefined,
            (e: unknown) => e,
          );
          if (error === undefined && MAY_PASS.has(name)) {
            continue;
          }
          const about = `${name} on ${failure.name} (${failure.message}): ${String(error)}`;
          assert.ok(error instanceof BaseError, about);
          assert.ok(!error.message.includes('{{'), about);
          if (ABOUT_DOCUMENT.some((cls) => error instanceof cls)) {
            assert.equal(error.params['collection'], collection.name, about);
            assert.equal(error.params['key'], 'k1', about);
          } else {
            assert.equal(error.params['connection'], collection.store.name, about);
            assert.equal(typeof error.params['op'], 'string', about);
          }
        }
      },
    );
  });
}

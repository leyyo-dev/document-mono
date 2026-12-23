import { dataSourcePools, DeveloperError, type DataSourcePool } from '@leyyo/core';
import { documentAttachWatch } from './attach-watch.ts';
import type { DocumentBase } from './base.ts';
import { documentHooks, type DocumentHook } from './hooks.ts';

/**
 * The document stores of the process, by name (the pool of `@leyyo/core`): `get(name?)` throws
 * `leyyo.document.not-found`; `hook(...)` takes a `DocumentHook` or a transport of its events. A
 * read attaches the setups left without `.attach()` first.
 */
export type DocumentPool = DataSourcePool<DocumentBase, DocumentHook>;

/** The document stores of the process: `documents.get('main')`. */
export const documents: DocumentPool = dataSourcePools.create<DocumentBase, DocumentHook>({
  hooks: documentHooks,
  resetKey: 'leyyo.document.documents',
  // One attached after the host started joins the lifecycle too (record-39).
  onAdd: (store) => {
    documentAttachWatch.added(store);
  },
  errors: {
    notFound: (name) =>
      new DeveloperError(
        'leyyo.document.not-found',
        `No document store named "${name}" is attached`,
        {
          name,
          hint: 'The pool holds only attached setups, by name (main without one); they are attached at bootstrap at the latest.',
          fix: `Create the setup under this name, e.g. DocumentMongodb.named('${name}').configure(...), or ask for a name that is attached; read it after bootstrap.`,
        },
      ),
    duplicateName: (connection) =>
      new DeveloperError(
        'leyyo.document.duplicate-name',
        `A document store named "${connection.name}" is already attached`,
        {
          name: connection.name,
          hint: 'Document stores are told apart by their names; a second one with the same name could not be found again.',
          fix: `Create the "${connection.name}" setup once, or give the second one another name: ${connection.constructor.name}.create('other-name').`,
        },
      ),
  },
});

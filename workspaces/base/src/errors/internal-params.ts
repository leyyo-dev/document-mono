/**
 * The params of the package's errors that tell the inside of the service: the code that catches
 * an error reads them and the log writes them, but no caller gets them (`internalParams` of
 * `@ErrorDef`), so the default answer names no connection, driver, database, container, table,
 * collection or index, nor the fields of a broken index. The key of the document stays: the caller
 * gave it. A service that wants one of them in its answer turns the error into its own.
 */
export const DOCUMENT_INTERNAL_PARAMS: readonly string[] = [
  'connection',
  'driver',
  'database',
  'container',
  'table',
  'collection',
  'index',
  'fields',
];

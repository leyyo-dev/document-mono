import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';
import { DOCUMENT_INTERNAL_PARAMS } from './internal-params.ts';

/**
 * `insert` found a document with the key already, or a write broke a unique index: then the
 * index is in its params (`index`) and its `fields`, never their values, which may be personal
 * data. Only the service reads them: a caller gets neither (`DOCUMENT_INTERNAL_PARAMS`). A
 * service turns a broken index into its own error of the field (`{ field: 'email' }`),
 * which a front end shows under that field.
 */
@ErrorDef(FQN, {
  message: 'The {{collection}} document {{key}} already exists',
  internalParams: DOCUMENT_INTERNAL_PARAMS,
})
export class DocumentExistsError extends ConflictError {
  /** The fields of the unique index the write broke; empty for a taken key. */
  get fields(): readonly string[] {
    const fields = this.params['fields'];
    return Array.isArray(fields) ? fields.filter((i): i is string => typeof i === 'string') : [];
  }
}

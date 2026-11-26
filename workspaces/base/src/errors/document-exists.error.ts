import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from '../namespace.ts';

/**
 * `insert` found a document with the key already, or a write broke a unique index: then the
 * index is in its params (`index`) and its `fields`, never their values, which may be personal
 * data. A service turns a broken index into its own error of the field (`{ field: 'email' }`),
 * which a front end shows under that field.
 */
@ErrorDef(FQN, {
  message: 'Document {{key}} already exists in {{collection}}',
})
export class DocumentExistsError extends ConflictError {
  /** The fields of the unique index the write broke; empty for a taken key. */
  get fields(): readonly string[] {
    const fields = this.params['fields'];
    return Array.isArray(fields) ? fields.filter((i): i is string => typeof i === 'string') : [];
  }
}

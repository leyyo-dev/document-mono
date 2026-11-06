import { Config, Field, Secret } from '@leyyo/core';

/**
 * Settings of the Couchbase store (`COUCHBASE_*`). Each value may also be given in code through
 * `.couchbase({ ... })`; a second store reads its own section (`forkConfig`) and passes it there.
 */
@Config('leyyo.document.couchbase.CouchbaseConfig', { prefix: 'COUCHBASE' })
export class CouchbaseConfig {
  /** The connection string: `couchbase://host` or `couchbases://host` (`COUCHBASE_URL`). */
  @Field('text | undefined') url: string | undefined;
  /** `COUCHBASE_USERNAME`. */
  @Field('text | undefined') username: string | undefined;
  /** `COUCHBASE_PASSWORD`. */
  @Field('text | undefined') @Secret() password: string | undefined;
  /** The bucket of the collections (`COUCHBASE_BUCKET`). */
  @Field('text | undefined') bucket: string | undefined;
  /** The scope of the collections (`COUCHBASE_SCOPE`). */
  @Field('text') scope = '_default';
}

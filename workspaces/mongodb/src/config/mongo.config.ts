import { Config, Field, Secret } from '@leyyo/core';

/**
 * Settings of the MongoDB store (`MONGODB_*`). Each value may also be given in code through
 * `.mongo({ ... })`; a second store reads its own section (`forkConfig`) and passes it there.
 */
@Config('leyyo.document.mongodb.MongoConfig', { prefix: 'MONGODB' })
export class MongoConfig {
  /** The connection string: `mongodb://host` or `mongodb+srv://host` (`MONGODB_URL`). */
  @Field('text | undefined') @Secret() url: string | undefined;
  /** `MONGODB_USERNAME`; used when the code gives no `auth`. */
  @Field('text | undefined') username: string | undefined;
  /** `MONGODB_PASSWORD`; used when the code gives no `auth`. */
  @Field('text | undefined') @Secret() password: string | undefined;
  /** The database of the collections (`MONGODB_DATABASE`). */
  @Field('text | undefined') database: string | undefined;
}

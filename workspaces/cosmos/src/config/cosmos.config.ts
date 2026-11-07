import { Config, Field, Secret } from '@leyyo/core';

/**
 * Settings of the Cosmos DB store (`COSMOS_*`). Each value may also be given in code through
 * `.cosmos({ ... })`; a second store reads its own section (`forkConfig`) and passes it there.
 */
@Config('leyyo.document.cosmos.CosmosConfig', { prefix: 'COSMOS' })
export class CosmosConfig {
  /** The account endpoint: `https://<account>.documents.azure.com:443/` (`COSMOS_ENDPOINT`). */
  @Field('text | undefined') endpoint: string | undefined;
  /** The account key (`COSMOS_KEY`); leave it out for Entra ID credentials in code. */
  @Field('text | undefined') @Secret() key: string | undefined;
  /** The database of the containers (`COSMOS_DATABASE`). */
  @Field('text | undefined') database: string | undefined;
  /** The container of every collection of the store (`COSMOS_CONTAINER`); `documents` when missing. */
  @Field('text | undefined') container: string | undefined;
}

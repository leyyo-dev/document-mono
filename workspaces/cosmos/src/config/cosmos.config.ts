import { Config, Field, Sealed, Secret } from '@leyyo/core';
import type { DocumentOptions } from '@leyyo/document';

/** The FQN of `DocumentCosmosConfig`, its token in `.configure(...)`. */
export const DOCUMENT_COSMOS_CONFIG = 'leyyo.document.cosmos.DocumentCosmosConfig';

/** The options of a Cosmos DB store. */
export interface DocumentCosmosOptions extends DocumentOptions {
  /** The account endpoint: `https://<account>.documents.azure.com:443/`. */
  readonly endpoint: string;
  /** The account key; leave it out for Entra ID credentials in `.native({ client })`. */
  readonly key?: string | undefined;
  /** The database of the containers. */
  readonly database: string;
  /** The container of every collection of the store; `documents` when missing. */
  readonly container?: string | undefined;
}

/**
 * The config of a Cosmos DB store, `DOCUMENT_COSMOS_*`, read only when a store uses it
 * (`.configure(DOCUMENT_COSMOS_CONFIG)`). The Cosmos SDK reads no environment variable of its own,
 * so there are no aliases.
 */
@Config(DOCUMENT_COSMOS_CONFIG, { prefix: 'DOCUMENT_COSMOS', onDemand: true })
export class DocumentCosmosConfig implements DocumentCosmosOptions {
  /** `DOCUMENT_COSMOS_ENDPOINT`. */
  @Field('text') @Sealed() endpoint!: string;
  /** `DOCUMENT_COSMOS_KEY`. */
  @Field('text | undefined') @Secret() @Sealed() key: string | undefined;
  /** `DOCUMENT_COSMOS_DATABASE`. */
  @Field('text') @Sealed() database!: string;
  /** `DOCUMENT_COSMOS_CONTAINER`. */
  @Field('text | undefined') @Sealed() container: string | undefined;
  /** `DOCUMENT_COSMOS_SCAN_LIMIT`. */
  @Field('integer | undefined') scanLimit: number | undefined;
}

import './guard.ts';

export {
  DOCUMENT_COSMOS_CONFIG,
  DocumentCosmosConfig,
  type DocumentCosmosOptions,
} from './config/cosmos.config.ts';
export {
  COSMOS_DEFAULT_PARTITION,
  CosmosCollection,
  DocumentCosmos,
  DocumentCosmosSetup,
  type CosmosPartitioner,
  type DocumentCosmosNative,
} from './cosmos.ts';
// The only Cosmos DB SDK of the process; applications import it from here.
export * as cosmos from '@azure/cosmos';

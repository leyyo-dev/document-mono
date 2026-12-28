import './leyyo/guard.ts';

export {
  DOCUMENT_COSMOS_CONFIG,
  DOCUMENT_COSMOS_DEFAULT_REQUEST_TIMEOUT_MS,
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
// The Cosmos DB SDK is not re-exported here: importing the driver loads none. It comes from
// `@leyyo/document-cosmos/sdk`.

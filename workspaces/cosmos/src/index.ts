import './guard.ts';

export { CosmosConfig } from './config/cosmos.config.ts';
export {
  CosmosCollection,
  CosmosSetup,
  CosmosStore,
  type CosmosOptions,
  type CosmosSetupOptions,
} from './cosmos.ts';
// The only Cosmos DB SDK of the process; applications import it from here.
export * as cosmos from '@azure/cosmos';

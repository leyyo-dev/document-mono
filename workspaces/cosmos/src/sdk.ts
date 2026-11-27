/**
 * The Cosmos DB SDK the driver uses, for applications: `import { cosmos } from
 * '@leyyo/document-cosmos/sdk'`. Kept out of the main entry, so importing the driver loads no SDK;
 * the driver loads it when a store opens. The only Cosmos DB SDK of the process.
 */
export * as cosmos from '@azure/cosmos';

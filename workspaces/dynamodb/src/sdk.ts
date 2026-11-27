/**
 * The AWS SDK the DynamoDB driver uses, for applications: `import { dynamodb, dynamodbDocument }
 * from '@leyyo/document-dynamodb/sdk'`. Kept out of the main entry, so importing the driver loads
 * no SDK; the driver loads it when a store opens. The only DynamoDB SDK of the process.
 */
export * as dynamodb from '@aws-sdk/client-dynamodb';
export * as dynamodbDocument from '@aws-sdk/lib-dynamodb';

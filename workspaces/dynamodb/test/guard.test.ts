import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/document-dynamodb', () => import('@leyyo/document-dynamodb'));

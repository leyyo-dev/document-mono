import { guardSuite } from '@leyyo/test/vitest';

guardSuite(2, '@leyyo/document-migrate', () => import('@leyyo/document-migrate'));

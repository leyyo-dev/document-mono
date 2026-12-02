import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  DocumentAuthenticationError,
  DocumentChangedError,
  DocumentConflictError,
  DocumentExistsError,
  DocumentAggregateItems,
  DocumentMissingError,
  DocumentOpItems,
  DocumentQuotaError,
  DocumentRegexInvalidError,
  DocumentRegexUnsafeError,
  DocumentRegexLimitError,
  DocumentScanLimitError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
} from '@leyyo/document';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported literal value and error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[document-t98] every literal value has a text', () => {
    const check = (fqn: string, items: readonly string[]): void => {
      testMatch.same(Object.keys(texts[fqn] ?? {}).sort(), [...items].sort(), fqn);
    };
    check('leyyo.document.DocumentOp', DocumentOpItems);
    check('leyyo.document.DocumentAggregate', DocumentAggregateItems);
  });

  test('[document-t99] every error class has a text', () => {
    const errors = texts['leyyo.document.error'] ?? {};
    for (const cls of [
      DocumentChangedError,
      DocumentExistsError,
      DocumentMissingError,
      DocumentScanLimitError,
      DocumentStoreError,
      DocumentUnavailableError,
      DocumentTimeoutError,
      DocumentQuotaError,
      DocumentConflictError,
      DocumentAuthenticationError,
      DocumentRegexInvalidError,
      DocumentRegexUnsafeError,
      DocumentRegexLimitError,
    ]) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
  });
});

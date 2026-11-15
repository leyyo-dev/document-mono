import { describe, expect, it } from 'vitest';
import {
  DocumentAuthenticationError,
  DocumentChangedError,
  DocumentConflictError,
  DocumentExistsError,
  DocumentAggregateItems,
  DocumentMissingError,
  DocumentOpItems,
  DocumentQuotaError,
  DocumentScanLimitError,
  DocumentStoreError,
  DocumentTimeoutError,
  DocumentUnavailableError,
} from '@leyyo/document';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported literal value and error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('[4.1] en texts', () => {
  it('[4.1.1] every literal value has a text', () => {
    const check = (fqn: string, items: readonly string[]): void => {
      expect(Object.keys(texts[fqn] ?? {}).sort(), fqn).toEqual([...items].sort());
    };
    check('leyyo.document.DocumentOp', DocumentOpItems);
    check('leyyo.document.DocumentAggregate', DocumentAggregateItems);
  });

  it('[4.1.2] every error class has a text', () => {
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
    ]) {
      expect(errors[cls.name], cls.name).toBeTypeOf('string');
    }
  });
});

import { DeveloperError } from '@leyyo/core';

/**
 * The longest timer of Node.js, in milliseconds (about 24.8 days): a longer one, `Infinity` or
 * `NaN` fires after 1 ms, so a limit above it would cut every call short instead of waiting longer.
 */
export const DOCUMENT_MAX_TIMER_MS = 2_147_483_647;

/** The range checks of the time and size settings of a store. */
export interface DocumentLimits {
  /**
   * Checks the time and size settings of options or of a config section: a time (`*Ms`) is a whole
   * number of milliseconds from 0 (no limit) to `DOCUMENT_MAX_TIMER_MS`, a size (`*Bytes`) a whole
   * number from 0. Missing values are not checked; `scanLimit` has its own check
   * (`leyyo.document.invalid-scan-limit`). The config sections pass it as their `validate`, so a
   * wrong value fails the load.
   * @returns `true`, for the `validate` of a config section.
   * @throws {DeveloperError} `leyyo.document.invalid-options`.
   */
  check(values: object): true;
}

class DocumentLimitsImpl implements DocumentLimits {
  check(values: object): true {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) {
        continue;
      }
      if (
        key.endsWith('Ms') &&
        (!Number.isInteger(value) ||
          (value as number) < 0 ||
          (value as number) > DOCUMENT_MAX_TIMER_MS)
      ) {
        throw this._invalid(
          key,
          value,
          `a whole number of milliseconds from 0 (no limit) to ${String(DOCUMENT_MAX_TIMER_MS)}`,
        );
      }
      if (key.endsWith('Bytes') && (!Number.isSafeInteger(value) || (value as number) < 0)) {
        throw this._invalid(key, value, 'a whole number of bytes from 0');
      }
    }
    return true;
  }

  private _invalid(option: string, value: unknown, expected: string): DeveloperError {
    return new DeveloperError(
      'leyyo.document.invalid-options',
      `The document store setting ${option} must be ${expected}`,
      {
        option,
        value,
        hint: `Time limits are whole milliseconds up to ${String(DOCUMENT_MAX_TIMER_MS)} (the longest timer of Node.js; a longer one, Infinity or NaN fires at once and fails every call), 0 turns a limit off; sizes are whole numbers from 0.`,
        fix: `Give ${option} as ${expected} in the options or in its key of the config (e.g. DOCUMENT_MONGODB_QUERY_TIMEOUT_MS=300000), or leave it out for its default.`,
      },
    );
  }
}

/** The range checks of the document store settings: `documentLimits.check(options)`. */
export const documentLimits: DocumentLimits = new DocumentLimitsImpl();

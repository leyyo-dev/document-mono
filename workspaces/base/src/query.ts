import { DeveloperError } from '@leyyo/core';
import { DocumentOpItems, type DocumentOp } from './document-op.ts';

/** A plain value a condition compares with. */
export type DocumentScalar = string | number | boolean;

/**
 * One condition: the field at `path` (dotted for nested fields) against the values.
 *
 * - Every operator except `null`, `not-null`, `undefined` and `not-undefined` is false for a field
 *   that is missing or `null`, also the `not-` ones.
 * - Comparisons (`gt` ... `between`) only match a field of the value's own type.
 * - `starts`, `ends`, `contains` and `matches` only match strings; `matches` takes `*` and `?`, or
 *   a regular expression written as `/.../`.
 * - `includes` (all values) and `intersects` (any value) only match arrays; `exists` (all keys)
 *   only matches objects.
 */
export interface DocumentCondition {
  readonly path: string;
  readonly op: DocumentOp;
  readonly values?: readonly DocumentScalar[];
}

/**
 * One element of the list at `any` (dotted, from the document or from the element around it)
 * matches every condition of `where`, whose paths start at the element:
 * `{ any: 'lines', where: [{ path: 'sku', op: 'eq', values: ['a'] }, { path: 'qty', op: 'gt',
 * values: [1] }] }` matches a document with one line of `a` over 1, not one line of `a` and another
 * over 1. Elements that are not objects never match; a missing field or one that is not a list
 * never matches.
 */
export interface DocumentAny {
  readonly any: string;
  readonly where: readonly DocumentWhere[];
}

/** A part of a query's conditions: a condition, or a condition on the elements of a list. */
export type DocumentWhere = DocumentCondition | DocumentAny;

/** A sort key. */
export interface DocumentOrder {
  readonly path: string;
  readonly direction: 'asc' | 'desc';
}

/** What `find` reads: conditions joined with AND, the order and the window. */
export interface DocumentQuery {
  readonly where?: readonly DocumentWhere[];
  readonly orderBy?: readonly DocumentOrder[];
  readonly limit?: number;
  readonly offset?: number;
  /** Reads its own writes made just before (slower); for tests and read-after-write flows. */
  readonly isConsistent?: boolean;
}

// How many values each operator takes; `-1` is one or more.
const ARITY: Readonly<Record<DocumentOp, number>> = {
  null: 0,
  'not-null': 0,
  undefined: 0,
  'not-undefined': 0,
  true: 0,
  false: 0,
  'empty-array': 0,
  'not-empty-array': 0,
  eq: 1,
  'not-eq': 1,
  gt: 1,
  gte: 1,
  lt: 1,
  lte: 1,
  starts: 1,
  'not-starts': 1,
  ends: 1,
  'not-ends': 1,
  matches: 1,
  'not-matches': 1,
  contains: 1,
  'not-contains': 1,
  between: 2,
  'not-between': 2,
  in: -1,
  'not-in': -1,
  includes: -1,
  'not-includes': -1,
  intersects: -1,
  'not-intersects': -1,
  exists: -1,
  'not-exists': -1,
};

// Operators whose values must be strings.
const STRING_OPS: ReadonlySet<DocumentOp> = new Set([
  'starts',
  'not-starts',
  'ends',
  'not-ends',
  'matches',
  'not-matches',
  'contains',
  'not-contains',
  'exists',
  'not-exists',
]);

// Operators whose values are compared by order: numbers or strings, all of one type.
const ORDER_OPS: ReadonlySet<DocumentOp> = new Set([
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'not-between',
]);

const SEGMENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Checks queries before a driver sees them, so drivers can trust paths and values. */
export class QueryCheck {
  /**
   * Checks a path: dotted segments of letters, digits and `_`, not starting with a digit.
   * @throws {DeveloperError} `leyyo.document.invalid-path`.
   */
  path(path: string): string[] {
    const segments = path.split('.');
    if (!segments.every((s) => SEGMENT.test(s))) {
      throw new DeveloperError('leyyo.document.invalid-path', 'A document path is not valid', {
        path,
      });
    }
    return segments;
  }

  /**
   * Checks the conditions, the order and the window of a query.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`,
   * `leyyo.document.invalid-window`.
   */
  query(query: DocumentQuery): void {
    for (const part of query.where ?? []) {
      this.where(part);
    }
    for (const order of query.orderBy ?? []) {
      this.path(order.path);
    }
    for (const [name, value] of [
      ['limit', query.limit],
      ['offset', query.offset],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new DeveloperError(
          'leyyo.document.invalid-window',
          'limit and offset are non-negative integers',
          { [name]: value },
        );
      }
    }
  }

  /**
   * Checks a part of the conditions; the conditions of an `any` need at least one.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`.
   */
  where(part: DocumentWhere): void {
    if (!('any' in part)) {
      this.condition(part);
      return;
    }
    this.path(part.any);
    if (part.where.length === 0) {
      throw new DeveloperError('leyyo.document.invalid-condition', 'any needs a condition', {
        path: part.any,
      });
    }
    for (const inner of part.where) {
      this.where(inner);
    }
  }

  /**
   * Checks one condition: a known operator, the number and the types of its values.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`.
   */
  condition(condition: DocumentCondition): void {
    this.path(condition.path);
    const { op } = condition;
    const values = condition.values ?? [];
    const fail = (reason: string): never => {
      throw new DeveloperError('leyyo.document.invalid-condition', reason, {
        path: condition.path,
        op,
      });
    };
    if (!(DocumentOpItems as readonly string[]).includes(op)) {
      fail('unknown operator');
    }
    const arity = ARITY[op];
    if (arity === -1 ? values.length === 0 : values.length !== arity) {
      fail(
        arity === -1
          ? 'the operator takes one or more values'
          : `the operator takes ${String(arity)} values`,
      );
    }
    if (!values.every((v) => ['string', 'number', 'boolean'].includes(typeof v))) {
      fail('values are strings, numbers or booleans');
    }
    if (values.some((v) => typeof v === 'number' && !Number.isFinite(v))) {
      fail('numbers are finite');
    }
    if (STRING_OPS.has(op) && !values.every((v) => typeof v === 'string')) {
      fail('the operator takes strings');
    }
    if (ORDER_OPS.has(op)) {
      const type = typeof values[0];
      if ((type !== 'string' && type !== 'number') || !values.every((v) => typeof v === type)) {
        fail('the operator takes numbers or strings of one type');
      }
    }
    if (op.endsWith('matches')) {
      this.pattern(values[0] as string);
    }
  }

  /**
   * The regular expression of a `matches` value: `*` and `?` as wildcards of the whole string, or
   * the expression between slashes.
   * @throws {DeveloperError} `leyyo.document.invalid-condition` for an expression that does not compile.
   */
  pattern(value: string): RegExp {
    if (value.length > 1 && value.startsWith('/') && value.endsWith('/')) {
      try {
        return new RegExp(value.slice(1, -1));
      } catch {
        throw new DeveloperError(
          'leyyo.document.invalid-condition',
          'The regular expression does not compile',
          { pattern: value },
        );
      }
    }
    const escaped = value
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`);
  }
}

/** Checks queries before a driver sees them. */
export const queryCheck = new QueryCheck();

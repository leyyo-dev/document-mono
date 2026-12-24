import { DeveloperError } from '@leyyo/core';
import { DocumentAggregateItems, type DocumentAggregate } from './document-aggregate.ts';
import { DocumentOpItems, type DocumentOp } from './document-op.ts';
import { DocumentPatternLengthError } from './errors/document-pattern-length.error.ts';
import { DocumentRegexInvalidError } from './errors/document-regex-invalid.error.ts';
import { DocumentRegexRefusedError } from './errors/document-regex-refused.error.ts';
import { DocumentRegexUnsafeError } from './errors/document-regex-unsafe.error.ts';
import { linearPattern } from './linear-pattern.ts';

/** A plain value a condition compares with. */
export type DocumentScalar = string | number | boolean;

/**
 * One condition: the field at `path` (dotted for nested fields) against the values.
 *
 * - Every operator except `null`, `not-null`, `undefined` and `not-undefined` is false for a field
 *   that is missing or `null`, also the `not-` ones.
 * - Comparisons (`gt` ... `between`) only match a field of the value's own type.
 * - `starts`, `ends`, `contains` and `matches` only match strings; `matches` takes `*` and `?`
 *   (at most `DOCUMENT_PATTERN_MAX_LENGTH` characters) over the whole string, or a regular
 *   expression written as `/.../` when the code allows one for the condition (`isRegexAllowed`).
 *   A wildcard never matches a line break (`\n`, `\r`, U+2028, U+2029), unlike `%` and `_` of SQL
 *   `LIKE`: the line breaks of the pattern and the text must be the same.
 * - `includes` (all values) and `intersects` (any value) only match arrays; `exists` (all keys)
 *   only matches objects.
 */
export interface DocumentCondition {
  readonly path: string;
  readonly op: DocumentOp;
  readonly values?: readonly DocumentScalar[];
  /**
   * Whether a `matches` value may be a regular expression (`/.../`); set by the code that builds
   * the condition for a field it trusts, never from what a client sent. Without it a regular
   * expression is refused with `DocumentRegexRefusedError`. An allowed one that does not compile
   * is refused with `DocumentRegexInvalidError`, one outside the linear subset (`linearPattern`:
   * no groups or alternatives, one unbounded repeat and only after `^`, ...) with
   * `DocumentRegexUnsafeError` and the reason; all are client errors (422).
   */
  readonly isRegexAllowed?: boolean;
}

/** The longest `matches` value, in characters; a longer one is refused with `DocumentPatternLengthError`. */
export const DOCUMENT_PATTERN_MAX_LENGTH = 100;

/** A checked `matches` value. */
export interface DocumentPattern {
  /**
   * The regular expression for stores that match one: a wildcard pattern anchored to the whole
   * string, its other characters escaped; a regular expression as written.
   */
  readonly source: string;
  /**
   * The same pattern for the backtracking engines (PCRE of MongoDB and Cosmos DB), which `source`
   * would let a pattern like `*a*a*a*a*b` keep busy for seconds per document: each `*` with the
   * text after it is an atomic group that takes the first place the text fits (`(?>G*?abc)`) and
   * never gives it back, so the engine never tries the other places; the text after the last
   * `*` takes the last place (`(?>G*abc)`), and the end of the text follows. `G` is one character
   * that is not a line break, as for `?`; a run of `*` is one. The first place is the best one
   * for the rest of the pattern, so the matches are those of `test`. A regular expression
   * (`/.../`) is one of the linear subset, which no backtracking engine can keep busy, with `.`
   * and a last `$` written as `test` reads them (`linearPattern.pcreOf`).
   * @see PCRE
   */
  readonly atomicSource: string;
  /**
   * Whether a text matches, in linear time: a wildcard pattern with two pointers, a regular
   * expression as a state machine (`linearPattern.test`), never on the engine of JavaScript.
   */
  test(text: string): boolean;
}

// The characters a wildcard does not match, like `.` of a regular expression without flags.
const LINE_BREAK = /[\n\r\u2028\u2029]/;
// One character a wildcard matches, for `atomicSource`: the line breaks as the characters
// themselves, since PCRE writes U+2028 as `\x{2028}` and JavaScript as `\u2028`.
const WILDCARD_CHAR = '[^\n\r\u2028\u2029]';
// The end of the text, also in PCRE, whose `$` matches before a final line break too.
const TEXT_END = '(?![\\s\\S])';

/**
 * Whether a text matches a wildcard pattern without line breaks (`*` any run, `?` one character):
 * two pointers that go back only to the last `*`, so no backtracking blows up.
 */
const wildcard = (pattern: string, text: string): boolean => {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (star !== -1) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === '*') {
    p++;
  }
  return p === pattern.length;
};

/**
 * Whether a text matches a wildcard pattern whose wildcards never match a line break: the line
 * breaks of both must be the same, and each line matches its own.
 */
const wildcardLines = (pattern: string, text: string): boolean => {
  if (!LINE_BREAK.test(pattern) && !LINE_BREAK.test(text)) {
    return wildcard(pattern, text);
  }
  const split = /([\n\r\u2028\u2029])/;
  const patterns = pattern.split(split);
  const texts = text.split(split);
  return (
    patterns.length === texts.length &&
    patterns.every((part, i) => (i % 2 === 1 ? part === texts[i] : wildcard(part, texts[i] ?? '')))
  );
};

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

/**
 * Branches joined with OR, each a list of conditions joined with AND:
 * `{ or: [[{ path: 'owner', op: 'eq', values: ['u1'] }], [{ path: 'shared', op: 'true' }]] }`
 * matches a document of `u1` or a shared one. At least two branches, none empty.
 */
export interface DocumentOr {
  readonly or: readonly (readonly DocumentWhere[])[];
}

/**
 * A part of a query's conditions: a condition, a condition on the elements of a list, or
 * branches joined with OR.
 */
export type DocumentWhere = DocumentCondition | DocumentAny | DocumentOr;

/** A sort key. */
export interface DocumentOrder {
  readonly path: string;
  readonly direction: 'asc' | 'desc';
}

/**
 * A place in the order of a query, for a keyset page (`DocumentQuery.after`): the values of a
 * document at the `orderBy` paths, in their order, and its key. `documentMatcher.position` makes
 * it of a document the caller holds.
 */
export interface DocumentAfter {
  /**
   * The values at the `orderBy` paths, one per term, as the document has them: any JSON value,
   * and `undefined` for a missing field. A missing field and a `null` one are two places of the
   * order (MongoDB alone sorts them as one), so a caller that sends the place as JSON keeps the
   * `undefined` apart: JSON writes it as `null`.
   */
  readonly values: readonly unknown[];
  /** The key of the document. */
  readonly key: string;
}

/** What `find` reads: conditions joined with AND (`DocumentOr` for OR), the order and the window. */
export interface DocumentQuery {
  readonly where?: readonly DocumentWhere[];
  /**
   * The paths of the body to return; the whole body when left out. A path that is missing, or
   * that steps through something other than an object, is left out; a path inside another
   * selected one adds nothing.
   */
  readonly select?: readonly string[];
  readonly orderBy?: readonly DocumentOrder[];
  readonly limit?: number;
  readonly offset?: number;
  /**
   * A keyset page: only the documents strictly after this place in the total order of the query,
   * which is the `orderBy` terms in their directions and then the key, exactly as the store
   * writes that order (the key in the direction of the last term, in every store:
   * `documentMatcher.keyDirection`). A loop that hands each page the place of its last document reads every
   * document that stays once, whatever is written or removed in between. Only with an `orderBy`,
   * never with an `offset`. A store that can seek reads from the place itself; elsewhere the base
   * reads in the order of the query past the place (`DocumentCollection.find`).
   */
  readonly after?: DocumentAfter;
  /** Reads its own writes made just before (slower); for tests and read-after-write flows. */
  readonly isConsistent?: boolean;
}

/** A value of a group: `fn` over the field at `path` (`count` without a path counts documents). */
export interface DocumentGroupValue {
  /** Its name in the result, in `having` and in `orderBy`. */
  readonly as: string;
  readonly fn: DocumentAggregate;
  readonly path?: string;
}

/** A condition on a value of a group (HAVING); only the operators of numbers and of null. */
export interface DocumentHaving {
  /** The `as` of a value. */
  readonly as: string;
  readonly op: DocumentOp;
  readonly values?: readonly DocumentScalar[];
}

/** A sort key of groups: a path of `groupBy`, or the `as` of a value. */
export interface DocumentGroupOrder {
  readonly by: string;
  readonly direction: 'asc' | 'desc';
}

/**
 * What `aggregate` reads: the documents that match `where`, grouped by the fields at `groupBy`
 * (one group of all of them when it is empty), with a value of each group per `values`; the groups
 * that match `having`, in the order and the window.
 */
export interface DocumentGroupQuery {
  readonly where?: readonly DocumentWhere[];
  readonly groupBy: readonly string[];
  readonly values: readonly DocumentGroupValue[];
  readonly having?: readonly DocumentHaving[];
  /**
   * With an order, a `limit` or an `offset`, the `groupBy` paths the order does not name end it,
   * ascending: groups that are equal in the order come by their keys, so pages never overlap.
   */
  readonly orderBy?: readonly DocumentGroupOrder[];
  readonly limit?: number;
  readonly offset?: number;
  /** Reads its own writes made just before (slower). */
  readonly isConsistent?: boolean;
}

/** A group: the values of its `groupBy` fields in order (`null` for a missing one) and its values. */
export interface DocumentGroup {
  readonly keys: readonly unknown[];
  /** By `as`; `null` when no document of the group has a number at the path. */
  readonly values: Readonly<Record<string, number | null>>;
}

/** The groups of a window, and how many groups match in all. */
export interface DocumentGroupResult {
  readonly groups: readonly DocumentGroup[];
  readonly total: number;
}

// The operators a HAVING takes.
const HAVING_OPS: ReadonlySet<DocumentOp> = new Set([
  'null',
  'not-null',
  'eq',
  'not-eq',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'not-between',
] as DocumentOp[]);
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
export interface QueryCheck {
  /**
   * Checks a path: dotted segments of letters, digits and `_`, not starting with a digit, none of
   * them `__proto__` (it names the prototype of an object, never a field).
   * @throws {DeveloperError} `leyyo.document.invalid-path`.
   */
  path(path: string): string[];
  /**
   * Checks the conditions, the order, the window and the place (`after`) of a query.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`,
   * `leyyo.document.invalid-window`, `leyyo.document.invalid-after`.
   */
  query(query: DocumentQuery): void;
  /**
   * Checks a query of groups: its conditions, paths, value names (letters, digits and `_`, each
   * once), functions, HAVING on known values with numbers only, sort keys and window.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`,
   * `leyyo.document.invalid-group`, `leyyo.document.invalid-window`.
   */
  group(query: DocumentGroupQuery): void;
  /**
   * Checks a part of the conditions; the conditions of an `any` need at least one, an `or` at
   * least two branches, none empty.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`.
   */
  where(part: DocumentWhere): void;
  /**
   * Checks one condition: a known operator, the number and the types of its values.
   * @throws {DeveloperError} `leyyo.document.invalid-path`, `leyyo.document.invalid-condition`.
   */
  condition(condition: DocumentCondition): void;
  /**
   * Whether a condition of the parts, also inside an `any` or an `or`, is a `matches` with a
   * regular expression (`/.../`): a query whose time a driver bounds by the time left of the call.
   */
  hasRegex(where: readonly DocumentWhere[] | undefined): boolean;
  /**
   * The pattern of a `matches` condition: `*` and `?` as wildcards of the whole string, or the
   * expression between slashes when the condition allows one (`isRegexAllowed`). Callers that
   * test many texts compile it once per condition.
   * @throws {DocumentPatternLengthError} for a value over `DOCUMENT_PATTERN_MAX_LENGTH` characters.
   * @throws {DocumentRegexRefusedError} for a regular expression the condition does not allow.
   * @throws {DocumentRegexInvalidError} for an allowed expression that does not compile.
   * @throws {DocumentRegexUnsafeError} for an allowed expression outside the linear subset
   * (`linearPattern`), with the reason in `reason`.
   */
  pattern(
    condition: Pick<DocumentCondition, 'values' | 'isRegexAllowed'> &
      Partial<Pick<DocumentCondition, 'path' | 'op'>>,
  ): DocumentPattern;
}

class QueryCheckImpl implements QueryCheck {
  path(path: string): string[] {
    const segments = path.split('.');
    if (!segments.every((s) => SEGMENT.test(s) && s !== '__proto__')) {
      throw new DeveloperError(
        'leyyo.document.invalid-path',
        `The document path "${path}" is not valid`,
        {
          path,
          hint: 'A path is dotted segments of letters, digits and _, not starting with a digit and never __proto__; drivers put it into queries as is.',
          fix: "Write the path as dotted field names, e.g. 'brand.id' or 'lines.qty'; no spaces, dashes, brackets or empty segments.",
        },
      );
    }
    return segments;
  }

  query(query: DocumentQuery): void {
    for (const part of query.where ?? []) {
      this.where(part);
    }
    for (const order of query.orderBy ?? []) {
      this.path(order.path);
    }
    for (const path of query.select ?? []) {
      this.path(path);
    }
    for (const [name, value] of [
      ['limit', query.limit],
      ['offset', query.offset],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new DeveloperError(
          'leyyo.document.invalid-window',
          `The ${name} of a document query must be a non-negative integer`,
          {
            [name]: value,
            hint: 'limit and offset cut the matching documents; they are whole numbers of 0 or more.',
            fix: `Give ${name} a whole number of 0 or more, e.g. { limit: 20, offset: 40 }, or leave it out.`,
          },
        );
      }
    }
    if (query.after !== undefined) {
      this._after(query, query.after);
    }
  }

  group(query: DocumentGroupQuery): void {
    this.query({
      ...(query.where === undefined ? {} : { where: query.where }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(query.offset === undefined ? {} : { offset: query.offset }),
    });
    query.groupBy.forEach((p) => this.path(p));
    if (query.values.length === 0 && query.groupBy.length === 0) {
      throw new DeveloperError(
        'leyyo.document.invalid-group',
        'a query of groups has a groupBy or a value',
        {
          hint: 'Groups are made by groupBy paths and measured by values; a query with neither returns nothing.',
          fix: "Give groupBy paths or values: aggregate({ groupBy: ['status'], values: [{ as: 'n', fn: 'count' }] }).",
        },
      );
    }
    const names = new Set<string>();
    for (const value of query.values) {
      if (!NAME.test(value.as) || names.has(value.as)) {
        throw new DeveloperError(
          'leyyo.document.invalid-group',
          'a value has a name of its own: letters, digits and _',
          {
            as: value.as,
            hint: 'The name of a value is a column of the result and is used by HAVING and orderBy, so it is unique and plain.',
            fix: "Give every value a distinct name of letters, digits and _: { as: 'total_amount', fn: 'sum', path: 'amount' }.",
          },
        );
      }
      names.add(value.as);
      if (!(DocumentAggregateItems as readonly string[]).includes(value.fn)) {
        throw new DeveloperError('leyyo.document.invalid-group', 'unknown function', {
          as: value.as,
          fn: value.fn,
          hint: 'Every driver translates the same few aggregate functions.',
          fix: 'Use one of the functions count, sum, avg, min and max.',
        });
      }
      if (value.path !== undefined) {
        this.path(value.path);
      } else if (value.fn !== 'count') {
        throw new DeveloperError('leyyo.document.invalid-group', 'only count takes no path', {
          as: value.as,
          fn: value.fn,
          hint: 'count counts documents; sum, avg, min and max work on the numbers of a field.',
          fix: `Give the value the path it reads: { as: '${value.as}', fn: '${value.fn}', path: 'amount' }.`,
        });
      }
    }
    for (const having of query.having ?? []) {
      if (!names.has(having.as)) {
        throw new DeveloperError('leyyo.document.invalid-group', 'a HAVING names a value', {
          as: having.as,
          hint: 'HAVING filters the groups by one of their values, named by its as.',
          fix: 'Name one of the values of the query in having[].as (the as of a values entry).',
        });
      }
      if (!HAVING_OPS.has(having.op)) {
        throw new DeveloperError('leyyo.document.invalid-group', 'a HAVING compares numbers', {
          as: having.as,
          op: having.op,
          hint: 'The values of groups are numbers, so HAVING takes comparisons with numbers only.',
          fix: "Compare the value with numbers: { as: 'n', op: 'gte', values: [2] } (eq, not-eq, gt, gte, lt, lte, between, not-between).",
        });
      }
      this.condition({
        path: having.as,
        op: having.op,
        ...(having.values === undefined ? {} : { values: having.values }),
      });
      if ((having.values ?? []).some((v) => typeof v !== 'number')) {
        throw new DeveloperError('leyyo.document.invalid-group', 'a HAVING compares numbers', {
          as: having.as,
          op: having.op,
          hint: 'The values of groups are numbers, so HAVING takes comparisons with numbers only.',
          fix: "Compare the value with numbers: { as: 'n', op: 'gte', values: [2] } (eq, not-eq, gt, gte, lt, lte, between, not-between).",
        });
      }
    }
    for (const order of query.orderBy ?? []) {
      if (!names.has(order.by) && !query.groupBy.includes(order.by)) {
        throw new DeveloperError(
          'leyyo.document.invalid-group',
          'groups are sorted by a groupBy path or a value',
          {
            by: order.by,
            hint: 'The result holds only the groupBy paths and the values, so only they can sort it.',
            fix: 'Sort by one of the groupBy paths or by the as of a value.',
          },
        );
      }
    }
  }

  where(part: DocumentWhere): void {
    if ('or' in part) {
      if (part.or.length < 2 || part.or.some((b) => b.length === 0)) {
        throw new DeveloperError(
          'leyyo.document.invalid-condition',
          'or needs two branches or more, none empty',
          {
            branches: part.or.map((b) => b.length),
            hint: 'An or joins branches of conditions; one branch is a plain AND list, and an empty branch would match every document.',
            fix: "Give the or two branches or more, each with a condition: { or: [[{ path: 'a', op: 'eq', values: [1] }], [{ path: 'b', op: 'true' }]] }.",
          },
        );
      }
      for (const branch of part.or) {
        for (const inner of branch) {
          this.where(inner);
        }
      }
      return;
    }
    if (!('any' in part)) {
      this.condition(part);
      return;
    }
    this.path(part.any);
    if (part.where.length === 0) {
      throw new DeveloperError('leyyo.document.invalid-condition', 'any needs a condition', {
        path: part.any,
        hint: 'An any matches a list element against its conditions; without one it would match every element.',
        fix: `Give the any at least one condition: { any: '${part.any}', where: [{ path: 'sku', op: 'eq', values: ['a'] }] }.`,
      });
    }
    for (const inner of part.where) {
      this.where(inner);
    }
  }

  condition(condition: DocumentCondition): void {
    this.path(condition.path);
    const { op } = condition;
    const values = condition.values ?? [];
    const fail = (reason: string): never => {
      throw new DeveloperError('leyyo.document.invalid-condition', reason, {
        path: condition.path,
        op,
        hint: 'Conditions are checked before any driver sees them, so every store reads them the same way (the operators of the pag rule).',
        fix: `Write the condition as { path, op, values } with an operator of DocumentOpItems and the number and types of values it takes, e.g. { path: '${condition.path}', op: 'eq', values: ['a'] }.`,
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
      this.pattern(condition);
    }
  }

  hasRegex(where: readonly DocumentWhere[] | undefined): boolean {
    return (where ?? []).some((part) => {
      if ('or' in part) {
        return part.or.some((branch) => this.hasRegex(branch));
      }
      if ('any' in part) {
        return this.hasRegex(part.where);
      }
      const value = part.values?.[0];
      return (
        part.op.endsWith('matches') &&
        typeof value === 'string' &&
        value.length > 1 &&
        value.startsWith('/') &&
        value.endsWith('/')
      );
    });
  }

  pattern(
    condition: Pick<DocumentCondition, 'values' | 'isRegexAllowed'> &
      Partial<Pick<DocumentCondition, 'path' | 'op'>>,
  ): DocumentPattern {
    const value = String(condition.values?.[0] ?? '');
    if (value.length > DOCUMENT_PATTERN_MAX_LENGTH) {
      throw new DocumentPatternLengthError({
        path: condition.path,
        limit: DOCUMENT_PATTERN_MAX_LENGTH,
        // A search pattern may hold what a user typed: kept only where logs mask it.
        $sensitive: { pattern: value },
      });
    }
    if (value.length > 1 && value.startsWith('/') && value.endsWith('/')) {
      if (condition.isRegexAllowed !== true) {
        throw new DocumentRegexRefusedError({
          path: condition.path,
          $sensitive: { pattern: value },
        });
      }
      const source = value.slice(1, -1);
      try {
        // Only to tell an expression that does not compile from one outside the subset; it never
        // runs on this engine.
        new RegExp(source);
      } catch {
        throw new DocumentRegexInvalidError({
          path: condition.path,
          // A search pattern may hold what a user typed: kept only where logs mask it.
          $sensitive: { pattern: value },
        });
      }
      const reason = linearPattern.problemOf(source);
      const pcre = linearPattern.pcreOf(source);
      if (reason !== undefined || pcre === undefined) {
        throw new DocumentRegexUnsafeError({
          path: condition.path,
          reason: reason ?? 'outside the linear subset',
          $sensitive: { pattern: value },
        });
      }
      return {
        source,
        atomicSource: pcre,
        test: (text) => linearPattern.test(source, text) === true,
      };
    }
    const escaped = value
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.');
    return {
      source: `^${escaped}$`,
      atomicSource: this._atomic(value),
      test: (text) => wildcardLines(value, text),
    };
  }

  /** Checks the place of a keyset page against the order and the window of its query. */
  private _after(query: DocumentQuery, after: DocumentAfter): void {
    const orderBy = query.orderBy ?? [];
    const fail = (reason: string, hint: string, fix: string): never => {
      throw new DeveloperError('leyyo.document.invalid-after', reason, {
        orderBy: orderBy.map((o) => o.path),
        ...(query.offset === undefined ? {} : { offset: query.offset }),
        hint,
        fix,
      });
    };
    const example =
      "{ orderBy: [{ path: 'createdAt', direction: 'asc' }], limit: 100, after: documentMatcher.position(last, orderBy) }";
    if (orderBy.length === 0) {
      fail(
        'after needs an orderBy',
        'after is a place in the order of the query; without an orderBy a query promises no order, so no place in it.',
        `Give the order the pages are read in: ${example}.`,
      );
    }
    if (query.offset !== undefined) {
      fail(
        'after and offset never come together',
        'after says where the page starts by the place of a document, offset by a count of documents; together they would mean two starts.',
        `Leave the offset out and hand each page the place of the last document of the one before: ${example}.`,
      );
    }
    const values: unknown = (after as Partial<DocumentAfter> | null)?.values;
    const key: unknown = (after as Partial<DocumentAfter> | null)?.key;
    if (!Array.isArray(values) || values.length !== orderBy.length) {
      fail(
        'after has one value per orderBy term',
        'The values of after are the values of the last document at the orderBy paths, in their order (undefined for a missing field).',
        `Make it of the last document with documentMatcher.position(last, orderBy): ${example}.`,
      );
    }
    if (typeof key !== 'string' || key === '') {
      fail(
        'after has the key of a document',
        'The key ends the order of every ordered query, so the place of a document is its order values and its key.',
        `Make it of the last document with documentMatcher.position(last, orderBy): ${example}.`,
      );
    }
    if (!(values as unknown[]).every((v) => v === undefined || this._isJson(v))) {
      fail(
        'the values of after are JSON values, or undefined for a missing field',
        'A place holds what a document has at the orderBy paths: null, a boolean, a finite number, a string, a list or an object.',
        `Make it of the last document with documentMatcher.position(last, orderBy): ${example}.`,
      );
    }
  }

  /** Whether a value is one a document holds: JSON, with finite numbers. */
  private _isJson(value: unknown): boolean {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      return true;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value);
    }
    if (Array.isArray(value)) {
      return value.every((v) => this._isJson(v));
    }
    return (
      typeof value === 'object' &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Object.values(value).every((v) => this._isJson(v))
    );
  }

  /** The `atomicSource` of a wildcard pattern. */
  private _atomic(value: string): string {
    const escape = (part: string): string =>
      part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\?/g, WILDCARD_CHAR);
    const parts = value.replace(/\*+/g, '*').split('*');
    const first = escape(parts[0] ?? '');
    if (parts.length === 1) {
      return `^${first}${TEXT_END}`;
    }
    const middle = parts
      .slice(1, -1)
      .map((part) => `(?>${WILDCARD_CHAR}*?${escape(part)})`)
      .join('');
    const last = `(?>${WILDCARD_CHAR}*${escape(parts.at(-1) ?? '')})`;
    return `^${first}${middle}${last}${TEXT_END}`;
  }
}

/** Checks queries before a driver sees them. */
export const queryCheck: QueryCheck = new QueryCheckImpl();

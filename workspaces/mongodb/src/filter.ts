import { DeveloperError } from '@leyyo/core';
import {
  documentMatcher,
  queryCheck,
  type DocumentAfter,
  type DocumentAny,
  type DocumentCondition,
  type DocumentGroupValue,
  type DocumentIndex,
  type DocumentOrder,
  type DocumentScalar,
  type DocumentWhere,
} from '@leyyo/document';
import type { Document } from 'mongodb';

/** An aggregation expression of MongoDB. */
type Expr = unknown;

const NONE = '$$REMOVE';

// The BSON types a JSON document holds, in the order MongoDB sorts them (after null and missing,
// which it sorts as one place).
const SORTED_TYPES = ['number', 'string', 'object', 'array', 'bool'] as const;

/**
 * Builds MongoDB filters from checked conditions. Every condition becomes an exact `$expr` with the
 * semantics of `DocumentCondition` (no matching inside arrays, no comparing across types); the
 * conditions MongoDB can answer from an index also get a looser match before it, so indexes are
 * used and the `$expr` only checks what they found. Values are wrapped in `$literal`, so a string
 * starting with `$` is never read as a field.
 */
export class MongoFilter {
  /** The `$expr` variables of `any` made so far, so nested ones get their own names. */
  private _variables = 0;

  /** The filter of `find` and `count`: `{}` for no conditions. */
  filter(where: readonly DocumentWhere[]): Document {
    if (where.length === 0) {
      return {};
    }
    const loose = where.flatMap((w) => {
      const match = 'any' in w || 'or' in w ? undefined : this.loose(w);
      return match === undefined ? [] : [match];
    });
    return { $and: [...loose, { $expr: this.exact(where, '$$CURRENT') }] };
  }

  /**
   * The documents strictly after a place in the sort `{ ...orderBy, _id }` (`_id` in the direction of the last
   * term, `documentMatcher.keyDirection`), as a filter beside
   * the conditions: an `$or` ladder with one branch per term (the terms before it at the place,
   * this one beyond it), then `_id`. Written in the order MongoDB sorts by:
   *
   * - A missing field and `null` are one place, the first: `{ path: null }` is "at it" for both,
   *   `{ path: { $ne: null } }` everything after it; so a place with a missing value and one with
   *   `null` are written alike.
   * - `$gt` and `$lt` compare only inside the type of their value, so the types that sort after
   *   (numbers, strings, objects, lists, booleans, in that order) or before it are added by
   *   `$type`.
   *
   * The place holds scalars only (`isSeekable`). A range of the first term goes before the ladder
   * (`_bound`).
   */
  after(orderBy: readonly DocumentOrder[], after: DocumentAfter): Document {
    const branches: Document[] = [];
    const same: Document[] = [];
    for (const [i, order] of orderBy.entries()) {
      const value = after.values[i] ?? null;
      const beyond = this._beyond(order, value);
      if (beyond !== undefined) {
        branches.push(same.length === 0 ? beyond : { $and: [...same, beyond] });
      }
      same.push({ [order.path]: value === null ? null : { $eq: value } });
    }
    const beyondKey = documentMatcher.keyDirection(orderBy) === 'asc' ? '$gt' : '$lt';
    branches.push({ $and: [...same, { _id: { [beyondKey]: after.key } }] });
    const ladder = branches.length === 1 ? (branches[0] ?? {}) : { $or: branches };
    const bound = this._bound(orderBy[0], after.values[0] ?? null);
    return bound === undefined ? ladder : { $and: [bound, ladder] };
  }

  /**
   * A range of the first term that holds every document of the ladder, said once more as one
   * condition: the planner gives an `$or` no bounds on the index that serves the sort and reads
   * it from its start, while this range starts the scan at the first order value of the place.
   * `$not` is the one comparison that is not kept inside a type: "not below the value" is the
   * value's type from it on and every type after it (`null` and a missing field are taken out,
   * they come first); "not above it" is everything down from it.
   */
  private _bound(order: DocumentOrder | undefined, value: unknown): Document | undefined {
    if (order === undefined || value === null) {
      return undefined;
    }
    return {
      [order.path]:
        order.direction === 'asc' ? { $not: { $lt: value }, $ne: null } : { $not: { $gt: value } },
    };
  }

  /**
   * Whether `after` can write the place: every value is missing, `null`, a boolean, a number or
   * a string. MongoDB sorts a list by one of its elements and compares it whole, so no filter
   * says "after this list"; an object is left to the base with it.
   */
  isSeekable(after: DocumentAfter): boolean {
    return after.values.every((v) => v === undefined || v === null || typeof v !== 'object');
  }

  /** The documents beyond a value in the order of one term, or `undefined` when there are none. */
  private _beyond(order: DocumentOrder, value: unknown): Document | undefined {
    const { path } = order;
    const isAscending = order.direction === 'asc';
    if (value === null) {
      return isAscending ? { [path]: { $ne: null } } : undefined;
    }
    const type = typeof value === 'boolean' ? 'bool' : (typeof value as 'number' | 'string');
    const at = SORTED_TYPES.indexOf(type);
    const types = isAscending ? SORTED_TYPES.slice(at + 1) : SORTED_TYPES.slice(0, at);
    const parts: Document[] = [
      { [path]: { [isAscending ? '$gt' : '$lt']: value } },
      ...(types.length === 0 ? [] : [{ [path]: { $type: [...types] } }]),
      ...(isAscending ? [] : [{ [path]: null }]),
    ];
    return parts.length === 1 ? parts[0] : { $or: parts };
  }

  /** The conditions joined with AND, on the object at `root`. */
  exact(where: readonly DocumentWhere[], root: string): Expr {
    return {
      $and: where.map((w) => this.part(w, root)),
    };
  }

  /** A part of the conditions on the object at `root`: a condition, an `any`, or an `or`. */
  part(part: DocumentWhere, root: string): Expr {
    if ('or' in part) {
      return { $or: part.or.map((branch) => this.exact(branch, root)) };
    }
    return 'any' in part ? this.any(part, root) : this.condition(part, root);
  }

  /** One element of the list matches every condition; elements that are not objects never do. */
  any(part: DocumentAny, root: string): Expr {
    const name = `v${String(this._variables++)}`;
    const element = `$$${name}`;
    return {
      $let: {
        vars: { list: this.path(part.any, root) },
        in: {
          $cond: [
            { $isArray: '$$list' },
            {
              $anyElementTrue: [
                {
                  $map: {
                    input: '$$list',
                    as: name,
                    in: {
                      $cond: [
                        { $eq: [{ $type: element }, 'object'] },
                        this.exact(part.where, element),
                        false,
                      ],
                    },
                  },
                },
              ],
            },
            false,
          ],
        },
      },
    };
  }

  /** One condition on the field at its path under `root`. */
  condition(condition: DocumentCondition, root: string): Expr {
    return {
      $let: { vars: { x: this.path(condition.path, root) }, in: this.compare('$$x', condition) },
    };
  }

  /**
   * The field at a dotted path under `root`, or missing when a segment is missing or a parent is
   * not an object; unlike `$a.b`, it never steps into arrays.
   */
  path(path: string, root: string): Expr {
    return queryCheck.path(path).reduce<Expr>(
      (input, field) => ({
        $let: {
          vars: { o: input },
          in: {
            $cond: [
              { $eq: [{ $type: '$$o' }, 'object'] },
              { $getField: { field, input: '$$o' } },
              NONE,
            ],
          },
        },
      }),
      root,
    );
  }

  /** A condition on the expression `x`, the semantics of `DocumentCondition`. */
  compare(x: string, condition: Pick<DocumentCondition, 'op' | 'values' | 'isRegexAllowed'>): Expr {
    const values = condition.values ?? [];
    const [first, second] = values as [DocumentScalar, DocumentScalar];
    const type = { $type: x };
    const isValued = { $not: [{ $in: [type, ['missing', 'null']] }] };
    const isString = { $eq: [type, 'string'] };
    const isArray = { $isArray: x };
    const isObject = { $eq: [type, 'object'] };
    const isTyped = typeof first === 'number' ? { $isNumber: x } : isString;
    const when = (test: Expr, then: Expr): Expr => ({ $cond: [test, then, false] });
    const not = (e: Expr): Expr => ({ $not: [e] });
    const lit = (v: unknown): Expr => ({ $literal: v });
    const all = { $setIsSubset: [lit(values), x] };
    const some = { $gt: [{ $size: { $setIntersection: [x, lit(values)] } }, 0] };
    const keys = {
      $setIsSubset: [lit(values), { $map: { input: { $objectToArray: x }, as: 'e', in: '$$e.k' } }],
    };
    const starts = { $eq: [{ $indexOfCP: [x, lit(first)] }, 0] };
    const length = { $strLenCP: lit(first) };
    const ends = {
      $let: {
        vars: { n: { $strLenCP: x } },
        in: when(
          { $gte: ['$$n', length] },
          {
            $eq: [{ $substrCP: [x, { $subtract: ['$$n', length] }, length] }, lit(first)],
          },
        ),
      },
    };
    const contains = { $gte: [{ $indexOfCP: [x, lit(first)] }, 0] };
    const regex = {
      $regexMatch: { input: x, regex: lit(queryCheck.pattern(condition).atomicSource) },
    };
    const between = { $and: [{ $gte: [x, lit(first)] }, { $lte: [x, lit(second)] }] };
    switch (condition.op) {
      case 'null':
        return { $eq: [type, 'null'] };
      case 'not-null':
        return isValued;
      case 'undefined':
        return { $eq: [type, 'missing'] };
      case 'not-undefined':
        return { $ne: [type, 'missing'] };
      case 'true':
        return { $eq: [x, true] };
      case 'false':
        return { $eq: [x, false] };
      case 'empty-array':
        return when(isArray, { $eq: [{ $size: x }, 0] });
      case 'not-empty-array':
        return when(isArray, { $gt: [{ $size: x }, 0] });
      case 'eq':
        return { $eq: [x, lit(first)] };
      case 'not-eq':
        return when(isValued, { $ne: [x, lit(first)] });
      case 'gt':
        return when(isTyped, { $gt: [x, lit(first)] });
      case 'gte':
        return when(isTyped, { $gte: [x, lit(first)] });
      case 'lt':
        return when(isTyped, { $lt: [x, lit(first)] });
      case 'lte':
        return when(isTyped, { $lte: [x, lit(first)] });
      case 'between':
        return when(isTyped, between);
      case 'not-between':
        return when(isTyped, not(between));
      case 'starts':
        return when(isString, starts);
      case 'not-starts':
        return when(isString, not(starts));
      case 'ends':
        return when(isString, ends);
      case 'not-ends':
        return when(isString, not(ends));
      case 'contains':
        return when(isString, contains);
      case 'not-contains':
        return when(isString, not(contains));
      case 'matches':
        return when(isString, regex);
      case 'not-matches':
        return when(isString, not(regex));
      case 'in':
        return { $in: [x, lit(values)] };
      case 'not-in':
        return when(isValued, not({ $in: [x, lit(values)] }));
      case 'includes':
        return when(isArray, all);
      case 'not-includes':
        return when(isArray, not(all));
      case 'intersects':
        return when(isArray, some);
      case 'not-intersects':
        return when(isArray, not(some));
      case 'exists':
        return when(isObject, keys);
      case 'not-exists':
        return when(isObject, not(keys));
    }
  }

  /**
   * A query-language match that finds at least the documents of the condition, so an index can
   * answer it; `undefined` when there is none. It may match more (inside arrays, through arrays of
   * objects); the exact `$expr` removes those.
   */
  loose(condition: DocumentCondition): Document | undefined {
    const { path, op } = condition;
    const values = condition.values ?? [];
    const [first, second] = values;
    switch (op) {
      case 'eq':
        return { [path]: { $eq: first } };
      case 'true':
      case 'false':
        return { [path]: { $eq: op === 'true' } };
      case 'null':
        return { [path]: { $eq: null } };
      case 'not-null':
      case 'not-undefined':
        return { [path]: { $exists: true } };
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        return { [path]: { [`$${op}`]: first } };
      case 'between':
        return { [path]: { $gte: first, $lte: second } };
      case 'in':
      case 'intersects':
        return { [path]: { $in: values } };
      case 'includes':
        return { [path]: { $all: values } };
      case 'starts':
        return { [path]: { $regex: `^${String(first).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } };
      // MongoDB cannot answer these from an index, or matches less than they do.
      case 'undefined':
      case 'not-eq':
      case 'not-between':
      case 'not-starts':
      case 'ends':
      case 'not-ends':
      case 'contains':
      case 'not-contains':
      case 'matches':
      case 'not-matches':
      case 'not-in':
      case 'not-includes':
      case 'not-intersects':
      case 'empty-array':
      case 'not-empty-array':
      case 'exists':
      case 'not-exists':
        return undefined;
    }
  }

  /**
   * The partial filter of an index: the conditions MongoDB takes there (equality, ranges,
   * booleans, presence); the others are left out, so the index covers more documents than asked.
   */
  partial(index: DocumentIndex): Document | undefined {
    const parts = (index.where ?? []).flatMap((c) => {
      const allowed = [
        'eq',
        'true',
        'false',
        'not-null',
        'not-undefined',
        'gt',
        'gte',
        'lt',
        'lte',
        'between',
      ];
      const match = allowed.includes(c.op) ? this.loose(c) : undefined;
      return match === undefined ? [] : [match];
    });
    return parts.length === 0 ? undefined : { $and: parts };
  }

  /**
   * The partial filter of a unique index: every field present (a document missing one is left
   * out, as the base says) and the index's conditions. Unlike `partial`, nothing may be left out,
   * since that would make the index stricter than asked: MongoDB takes equality, booleans,
   * ranges and presence there. `undefined` becomes `null` equality, which also takes a field that
   * is null.
   * @throws {DeveloperError} `leyyo.document.mongodb.unique-condition` for another operator.
   */
  uniquePartial(index: DocumentIndex): Document {
    const parts: Document[] = index.fields.map((f) => ({ [f]: { $exists: true } }));
    for (const condition of index.where ?? []) {
      const exact = [
        'eq',
        'true',
        'false',
        'not-null',
        'not-undefined',
        'gt',
        'gte',
        'lt',
        'lte',
        'between',
      ];
      if (condition.op === 'undefined' || condition.op === 'null') {
        parts.push({ [condition.path]: { $eq: null } });
      } else if (exact.includes(condition.op)) {
        parts.push(this.loose(condition) ?? {});
      } else {
        throw new DeveloperError(
          'leyyo.document.mongodb.unique-condition',
          `The unique index "${index.name}" of MongoDB cannot take the condition ${condition.op} on "${condition.path}"`,
          {
            name: index.name,
            path: condition.path,
            op: condition.op,
            hint: 'A partial filter of a MongoDB unique index takes only equality, booleans, ranges and presence; leaving a condition out would make it stricter.',
            fix: 'Use eq, true, false, null, not-null, undefined, not-undefined, gt, gte, lt, lte or between in the where of the unique index, or drop unique.',
          },
        );
      }
    }
    return { $and: parts };
  }

  /** The accumulators of a group value; `sum` gets a second one that counts its numbers. */
  accumulators(value: DocumentGroupValue, at: number): Record<string, Expr> {
    const name = `a${String(at)}`;
    if (value.path === undefined) {
      return { [name]: { $sum: 1 } };
    }
    const field = (then: Expr, otherwise: Expr, test: (x: string) => Expr): Expr => ({
      $let: {
        vars: { x: this.path(value.path ?? '', '$$CURRENT') },
        in: { $cond: [test('$$x'), then, otherwise] },
      },
    });
    const isValued = (x: string): Expr => ({
      $not: [{ $in: [{ $type: x }, ['missing', 'null']] }],
    });
    const isNumber = (x: string): Expr => ({ $isNumber: x });
    switch (value.fn) {
      case 'count':
        return { [name]: { $sum: field(1, 0, isValued) } };
      case 'sum':
        return {
          [name]: { $sum: field('$$x', 0, isNumber) },
          [`n${String(at)}`]: { $sum: field(1, 0, isNumber) },
        };
      case 'avg':
      case 'min':
      case 'max':
        // They skip nulls; a group without a number gets null.
        return { [name]: { [`$${value.fn}`]: field('$$x', null, isNumber) } };
    }
  }
}

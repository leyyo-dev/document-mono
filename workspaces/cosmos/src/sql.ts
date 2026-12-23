import { DeveloperError } from '@leyyo/core';
import {
  documentMatcher,
  queryCheck,
  type DocumentAfter,
  type DocumentAny,
  type DocumentCondition,
  type DocumentOrder,
  type DocumentScalar,
  type DocumentWhere,
} from '@leyyo/document';
import type { JSONValue, SqlParameter } from '@azure/cosmos';

/** The property of an item holding the document's body. */
export const BODY = 'v';

/** The property of an item holding the document's key; the last key of every sort. */
const KEY = 'k';

// The type checks of the values a body holds, in the order `ORDER BY` sorts their types (after
// undefined, the first place).
const SORTED_TYPES = ['IS_NULL', 'IS_BOOL', 'IS_NUMBER', 'IS_STRING', 'IS_ARRAY', 'IS_OBJECT'];

/** Cosmos DB's answer to a sort that no composite index serves (status 400). */
const NO_COMPOSITE_INDEX = /composite index/i;

/** One path of a composite index, as the indexing policy of a container writes it. */
export interface CosmosIndexPath {
  /** The JSON path: `/v/a/b`, `/k`. */
  readonly path: string;
  /** `ascending` or `descending`. */
  readonly order: 'ascending' | 'descending';
}

/** Where a sort ran, for the message of a missing composite index. */
export interface CosmosIndexTarget {
  /** The collection queried. */
  readonly collection: string;
  /** The container of the store. */
  readonly container: string;
}

/**
 * Builds the SQL of Cosmos DB (NoSQL API) from checked conditions on the body (`c["v"]`). Paths
 * use the bracket form, so any segment is a property name and never steps into an array; values
 * are named parameters. Cosmos DB compares values of different types as undefined, and
 * `NOT undefined` stays undefined, so the `not-` operators that must be true across types say so
 * (`?? true`) and the others check the type first.
 */
export class CosmosSql {
  /** The parameters collected so far. */
  readonly parameters: SqlParameter[] = [];
  private _root: string;
  /** The element variables of `any` made so far, so nested ones get their own names. */
  private _variables = 0;

  /** @param root - the body the paths start at: `c["v"]` for `FROM c`. */
  constructor(root = `c["${BODY}"]`) {
    this._root = root;
  }

  /**
   * The sort of a query: its paths, then the key in the direction of the last path
   * (`documentMatcher.keyDirection`), so pages of one order never overlap or skip a document;
   * without paths the key alone. A sort by a path takes two keys, which Cosmos DB serves only from
   * a composite index of the container (`compositeIndex`), in its order or in the exact reverse:
   * the index of an ascending sort serves the descending one too.
   */
  orderBy(orderBy: readonly DocumentOrder[] | undefined): string {
    const keys = (orderBy ?? []).map((o) => `${this.path(o.path)} ${o.direction.toUpperCase()}`);
    const direction = documentMatcher.keyDirection(orderBy ?? []).toUpperCase();
    return `ORDER BY ${[...keys, `c.${KEY} ${direction}`].join(', ')}`;
  }

  /**
   * The items strictly after a place in the sort of `orderBy(...)` (the paths, then the key in
   * the direction of the last path): one branch per path (the paths before it at the place, this one beyond it), then
   * the key. Cosmos DB compares values of different types as undefined, so the types that sort
   * after or before the value's own (undefined, null, booleans, numbers, strings, lists, objects,
   * in that order) are added by their type checks. The place holds scalars only (`isSeekable`).
   */
  after(orderBy: readonly DocumentOrder[], after: DocumentAfter): string {
    const branches: string[] = [];
    const same: string[] = [];
    const and = (parts: readonly string[]): string => parts.map((p) => `(${p})`).join(' AND ');
    for (const [i, order] of orderBy.entries()) {
      const x = this.path(order.path);
      const value = after.values[i];
      const bound = value === undefined || value === null ? '' : this.value(value);
      const beyond = this._beyond(x, order.direction === 'asc', value, bound);
      if (beyond !== undefined) {
        branches.push(and([...same, beyond]));
      }
      same.push(
        value === undefined
          ? `NOT IS_DEFINED(${x})`
          : value === null
            ? `IS_NULL(${x})`
            : `${x} = ${bound}`,
      );
    }
    const beyondKey = documentMatcher.keyDirection(orderBy) === 'asc' ? '>' : '<';
    branches.push(and([...same, `c.${KEY} ${beyondKey} ${this.value(after.key)}`]));
    return branches.map((b) => `(${b})`).join(' OR ');
  }

  /**
   * Whether `after` can write the place: every value is missing, `null`, a boolean, a number or
   * a string. A list or an object has no comparison in the SQL of Cosmos DB that follows its sort.
   */
  isSeekable(after: DocumentAfter): boolean {
    return after.values.every((v) => v === undefined || v === null || typeof v !== 'object');
  }

  /**
   * The composite index a sort by paths needs: each path in its order, then the key in the direction
   * of the last path. Cosmos DB reads a composite index in its order and in the exact reverse, so
   * the one named for an ascending sort (`path ASC, k ASC`) is the one a descending sort needs.
   */
  compositeIndex(orderBy: readonly DocumentOrder[]): CosmosIndexPath[] {
    // Checked paths are letters, digits and _, which index paths take as they are.
    return [
      ...orderBy.map((o): CosmosIndexPath => ({
        path: `/${[BODY, ...queryCheck.path(o.path)].join('/')}`,
        order: o.direction === 'asc' ? 'ascending' : 'descending',
      })),
      {
        path: `/${KEY}`,
        order: documentMatcher.keyDirection(orderBy) === 'asc' ? 'ascending' : 'descending',
      },
    ];
  }

  /**
   * The developer error of a sort that no composite index serves, naming the index to add; or
   * `undefined` when `e` is another error.
   */
  indexError(
    e: unknown,
    orderBy: readonly DocumentOrder[],
    target: CosmosIndexTarget,
  ): DeveloperError | undefined {
    const code: unknown =
      typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
    const message = e instanceof Error ? e.message : '';
    if (code !== 400 || orderBy.length === 0 || !NO_COMPOSITE_INDEX.test(message)) {
      return undefined;
    }
    const index = this.compositeIndex(orderBy);
    return new DeveloperError(
      'leyyo.document.cosmos.missing-composite-index',
      `Cosmos DB needs a composite index for this sort of ${target.collection}`,
      {
        collection: target.collection,
        container: target.container,
        index,
        hint: 'A sort by a path ends with the key, so pages never overlap or skip a document; Cosmos DB serves a sort by two or more keys only from a composite index of the container.',
        fix: `Add this composite index to the indexing policy of the container ${target.container} (portal, CLI or Bicep), once:\n"compositeIndexes": [${JSON.stringify(index)}]`,
      },
    );
  }

  /** The items beyond a value in the order of one path, or `undefined` when there are none. */
  private _beyond(
    x: string,
    isAscending: boolean,
    value: unknown,
    bound: string,
  ): string | undefined {
    const check =
      value === null
        ? 'IS_NULL'
        : typeof value === 'boolean'
          ? 'IS_BOOL'
          : typeof value === 'number'
            ? 'IS_NUMBER'
            : 'IS_STRING';
    // Undefined is before every type; it has no type check of its own.
    const at = value === undefined ? -1 : SORTED_TYPES.indexOf(check);
    const types = (
      isAscending ? SORTED_TYPES.slice(at + 1) : SORTED_TYPES.slice(0, Math.max(at, 0))
    ).map((t) => `${t}(${x})`);
    const parts = [
      ...(bound === '' ? [] : [`${x} ${isAscending ? '>' : '<'} ${bound}`]),
      ...types,
      ...(isAscending || value === undefined ? [] : [`NOT IS_DEFINED(${x})`]),
    ];
    return parts.length === 0 ? undefined : parts.join(' OR ');
  }

  /** A path in bracket form: `c["v"]["a"]["b"]`. */
  path(path: string): string {
    return `${this._root}${queryCheck
      .path(path)
      .map((s) => `["${s}"]`)
      .join('')}`;
  }

  /** A parameter. */
  value(value: unknown): string {
    const name = `@p${String(this.parameters.length)}`;
    // Values are the checked scalars and lists of a query: JSON.
    this.parameters.push({ name, value: value as JSONValue });
    return name;
  }

  /** The conditions joined with AND, or `true` for none. */
  where(conditions: readonly DocumentWhere[]): string {
    return conditions.length === 0
      ? 'true'
      : conditions.map((c) => `(${this.part(c)})`).join(' AND ');
  }

  /** A part of the conditions: a condition, an `any`, or an `or` of AND lists. */
  part(part: DocumentWhere): string {
    if ('or' in part) {
      return part.or.map((branch) => `(${this.where(branch)})`).join(' OR ');
    }
    return 'any' in part ? this.any(part) : this.condition(part);
  }

  /** One element of the list matches every condition; elements that are not objects never do. */
  any(part: DocumentAny): string {
    const list = this.path(part.any);
    const name = `e${String(this._variables++)}`;
    const outer = this._root;
    this._root = name;
    try {
      const inner = this.where(part.where);
      return `EXISTS(SELECT VALUE ${name} FROM ${name} IN ${list} WHERE IS_OBJECT(${name}) AND ${inner})`;
    } finally {
      this._root = outer;
    }
  }

  /** One condition, with the semantics of `DocumentCondition`. */
  condition(condition: DocumentCondition): string {
    const x = this.path(condition.path);
    const values = condition.values ?? [];
    const [first, second] = values as [DocumentScalar, DocumentScalar];
    const isValued = `IS_DEFINED(${x}) AND NOT IS_NULL(${x})`;
    const isString = `IS_STRING(${x})`;
    const isArray = `IS_ARRAY(${x})`;
    const isObject = `IS_OBJECT(${x})`;
    const isTyped = typeof first === 'number' ? `IS_NUMBER(${x})` : isString;
    const list = (): string => values.map((v) => this.value(v)).join(', ');
    const all = (): string =>
      values.map((v) => `ARRAY_CONTAINS(${x}, ${this.value(v)})`).join(' AND ');
    const some = (): string =>
      values.map((v) => `ARRAY_CONTAINS(${x}, ${this.value(v)})`).join(' OR ');
    const keys = (): string =>
      [...new Set(values.map(String))]
        .map((k) => `IS_DEFINED(${x}[${this.value(k)}])`)
        .join(' AND ');
    // In parentheses: the emulator reads `a AND x BETWEEN b AND c` wrongly without them.
    const between = (): string => `(${x} BETWEEN ${this.value(first)} AND ${this.value(second)})`;
    const regex = (): string =>
      `RegexMatch(${x}, ${this.value(queryCheck.pattern(condition).atomicSource)})`;
    switch (condition.op) {
      case 'null':
        return `IS_NULL(${x})`;
      case 'not-null':
        return isValued;
      case 'undefined':
        return `NOT IS_DEFINED(${x})`;
      case 'not-undefined':
        return `IS_DEFINED(${x})`;
      case 'true':
        return `${x} = true`;
      case 'false':
        return `${x} = false`;
      case 'empty-array':
        return `${isArray} AND ARRAY_LENGTH(${x}) = 0`;
      case 'not-empty-array':
        return `${isArray} AND ARRAY_LENGTH(${x}) > 0`;
      case 'eq':
        return `${x} = ${this.value(first)}`;
      case 'not-eq':
        // Another type compares as undefined: it is not equal.
        return `${isValued} AND ((${x} != ${this.value(first)}) ?? true)`;
      case 'gt':
        return `${isTyped} AND ${x} > ${this.value(first)}`;
      case 'gte':
        return `${isTyped} AND ${x} >= ${this.value(first)}`;
      case 'lt':
        return `${isTyped} AND ${x} < ${this.value(first)}`;
      case 'lte':
        return `${isTyped} AND ${x} <= ${this.value(first)}`;
      case 'between':
        return `${isTyped} AND ${between()}`;
      case 'not-between':
        return `${isTyped} AND NOT ${between()}`;
      case 'starts':
        return `${isString} AND STARTSWITH(${x}, ${this.value(first)}, false)`;
      case 'not-starts':
        return `${isString} AND NOT STARTSWITH(${x}, ${this.value(first)}, false)`;
      case 'ends':
        return `${isString} AND ENDSWITH(${x}, ${this.value(first)}, false)`;
      case 'not-ends':
        return `${isString} AND NOT ENDSWITH(${x}, ${this.value(first)}, false)`;
      case 'contains':
        return `${isString} AND CONTAINS(${x}, ${this.value(first)}, false)`;
      case 'not-contains':
        return `${isString} AND NOT CONTAINS(${x}, ${this.value(first)}, false)`;
      case 'matches':
        return `${isString} AND ${regex()}`;
      case 'not-matches':
        return `${isString} AND NOT ${regex()}`;
      case 'in':
        return `${x} IN (${list()})`;
      case 'not-in':
        // As for not-eq: another type compares as undefined, and it is none of the values.
        return `${isValued} AND ((NOT (${x} IN (${list()}))) ?? true)`;
      case 'includes':
        return `${isArray} AND ${all()}`;
      case 'not-includes':
        return `${isArray} AND NOT (${all()})`;
      case 'intersects':
        return `${isArray} AND (${some()})`;
      case 'not-intersects':
        return `${isArray} AND NOT (${some()})`;
      case 'exists':
        return `${isObject} AND ${keys()}`;
      case 'not-exists':
        return `${isObject} AND NOT (${keys()})`;
    }
  }
}

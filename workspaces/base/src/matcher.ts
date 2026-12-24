import type { DocumentRecord, DocumentValue } from './collection.ts';
import {
  queryCheck,
  type DocumentAfter,
  type DocumentCondition,
  type DocumentGroup,
  type DocumentGroupQuery,
  type DocumentGroupResult,
  type DocumentGroupValue,
  type DocumentOrder,
  type DocumentPattern,
  type DocumentWhere,
} from './query.ts';

const MISSING = Symbol('missing');

/** Selected paths as a tree: `true` takes the whole value, an object its own paths. */
export interface DocumentSelectTree {
  [segment: string]: DocumentSelectTree | true;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/**
 * The query AST evaluated in JavaScript, with the semantics of `DocumentCondition`: the memory
 * store answers every query with it, and the base runs with it what a driver's store cannot (the
 * scan path of `DocumentCollection`). Queries are checked before they get here.
 */
export interface DocumentMatcher {
  /** Whether a document matches every part of the conditions. */
  matches(value: DocumentValue, where: readonly DocumentWhere[]): boolean;
  /**
   * The order of two documents by the sort keys, in the collation of SQL++: missing, null,
   * false, true, numbers, strings (by UTF-16 code unit), arrays, objects.
   */
  compare(a: DocumentValue, b: DocumentValue, orderBy: readonly DocumentOrder[]): number;
  /**
   * The direction in which the key ends the order of a find: that of the last `orderBy` term
   * (ascending without one), in every store. So an order of one direction read backward is the
   * same order reversed, document for document, and an index of the order paths that ends with
   * the key serves both where the store reads an index backward (MongoDB; not Couchbase).
   */
  keyDirection(orderBy: readonly DocumentOrder[]): DocumentOrder['direction'];
  /**
   * The order of two keys at the end of the order of a find: by UTF-16 code unit, in the
   * direction of `keyDirection`. The base's sort of a scan and the memory store end with it.
   */
  compareKeys(a: string, b: string, orderBy: readonly DocumentOrder[]): number;
  /**
   * The place of a document in the order of a query, for the `after` of the next page
   * (`DocumentQuery.after`): its values at the `orderBy` paths (`undefined` for a missing field)
   * and its key. The document must hold the `orderBy` paths: one read with a `select` that leaves
   * them out has no place.
   */
  position(
    record: Pick<DocumentRecord, 'key' | 'value'>,
    orderBy: readonly DocumentOrder[],
  ): DocumentAfter;
  /**
   * The order of a document and a place by the sort keys alone, as `compare`: negative when the
   * document comes before the place, 0 when its order values are at the place (a tie, which the
   * keys decide). With `sortAs`, both sides are compared as it gives them (`undefined` for a
   * missing field): for a store that sorts two values at one place.
   */
  comparePlace(
    value: DocumentValue,
    after: DocumentAfter,
    orderBy: readonly DocumentOrder[],
    sortAs?: (value: unknown) => unknown,
  ): number;
  /**
   * The selected paths as a tree: a leaf (`true`) takes the whole value, a branch its own
   * selected paths. A path inside another one adds nothing: `['a', 'a.b']` is `{ a: true }`.
   */
  selectTree(select: readonly string[]): DocumentSelectTree;
  /** The selected paths without those inside another one: `['a', 'a.b', 'c.d']` is `['a', 'c.d']`. */
  selectPaths(select: readonly string[]): string[];
  /** The body with only the selected paths (see `DocumentQuery.select`). */
  project(value: DocumentValue, select: readonly string[]): DocumentValue;
  /** The items of the window: `offset` skipped, at most `limit` kept. */
  window<T>(items: readonly T[], offset?: unknown, limit?: number): T[];
  /**
   * The groups of the documents (which already match the query's conditions): grouped, valued,
   * kept by HAVING, sorted and cut to the window, with how many groups match in all.
   */
  group(values: readonly DocumentValue[], query: DocumentGroupQuery): DocumentGroupResult;
  /**
   * Whether the groups of the query come in a total order: it has an `orderBy`, a `limit` or an
   * `offset`. Then the `groupBy` paths the order does not name end it, ascending, in every store,
   * so groups that are equal in the order never change places between two pages.
   */
  hasGroupOrder(query: DocumentGroupQuery): boolean;
}

class DocumentMatcherImpl implements DocumentMatcher {
  // The pattern of each `matches` condition, compiled once for all the documents of a query.
  private readonly _patterns = new WeakMap<DocumentCondition, DocumentPattern>();

  matches(value: DocumentValue, where: readonly DocumentWhere[]): boolean {
    return where.every((part) => this._part(value, part));
  }

  compare(a: DocumentValue, b: DocumentValue, orderBy: readonly DocumentOrder[]): number {
    for (const order of orderBy) {
      const result = this._order(this._valueAt(a, order.path), this._valueAt(b, order.path));
      if (result !== 0) {
        return order.direction === 'asc' ? result : -result;
      }
    }
    return 0;
  }

  keyDirection(orderBy: readonly DocumentOrder[]): DocumentOrder['direction'] {
    return orderBy.at(-1)?.direction ?? 'asc';
  }

  compareKeys(a: string, b: string, orderBy: readonly DocumentOrder[]): number {
    const [low, high] = this.keyDirection(orderBy) === 'asc' ? [a, b] : [b, a];
    return low < high ? -1 : low > high ? 1 : 0;
  }

  position(
    record: Pick<DocumentRecord, 'key' | 'value'>,
    orderBy: readonly DocumentOrder[],
  ): DocumentAfter {
    return {
      values: orderBy.map((o) => {
        const value = this._valueAt(record.value, o.path);
        return value === MISSING ? undefined : structuredClone(value);
      }),
      key: record.key,
    };
  }

  comparePlace(
    value: DocumentValue,
    after: DocumentAfter,
    orderBy: readonly DocumentOrder[],
    sortAs: (value: unknown) => unknown = (v) => v,
  ): number {
    const seen = (v: unknown): unknown => {
      const sorted = sortAs(v === MISSING ? undefined : v);
      return sorted === undefined ? MISSING : sorted;
    };
    for (const [i, order] of orderBy.entries()) {
      const result = this._order(seen(this._valueAt(value, order.path)), seen(after.values[i]));
      if (result !== 0) {
        return order.direction === 'asc' ? result : -result;
      }
    }
    return 0;
  }

  selectTree(select: readonly string[]): DocumentSelectTree {
    // Without a prototype, so a segment named `constructor` or `toString` is a branch of its own
    // and never a member every object shares.
    const branch = (): DocumentSelectTree => Object.create(null) as DocumentSelectTree;
    const tree = branch();
    for (const path of [...select].sort((a, b) => a.split('.').length - b.split('.').length)) {
      const segments = path.split('.');
      const last = segments.pop() ?? path;
      let node: DocumentSelectTree | true = tree;
      for (const segment of segments) {
        const child: DocumentSelectTree | true | undefined = node[segment];
        if (child === true) {
          node = true;
          break;
        }
        node = child ?? (node[segment] = branch());
      }
      if (node !== true) {
        node[last] = true;
      }
    }
    return tree;
  }

  selectPaths(select: readonly string[]): string[] {
    const paths = (tree: DocumentSelectTree, prefix: string): string[] =>
      Object.entries(tree).flatMap(([key, node]) =>
        node === true ? [`${prefix}${key}`] : paths(node, `${prefix}${key}.`),
      );
    return paths(this.selectTree(select), '');
  }

  project(value: DocumentValue, select: readonly string[]): DocumentValue {
    const pick = (from: Record<string, unknown>, tree: DocumentSelectTree): DocumentValue => {
      const picked: DocumentValue = {};
      for (const [key, node] of Object.entries(tree)) {
        if (!Object.hasOwn(from, key)) {
          continue;
        }
        const child = from[key];
        if (node === true) {
          picked[key] = child;
        } else if (isObject(child)) {
          const inner = pick(child, node);
          if (Object.keys(inner).length > 0) {
            picked[key] = inner;
          }
        }
      }
      return picked;
    };
    return pick(value, this.selectTree(select));
  }

  window<T>(items: readonly T[], offset = 0, limit?: number): T[] {
    return items.slice(offset, limit === undefined ? undefined : offset + limit);
  }

  group(values: readonly DocumentValue[], query: DocumentGroupQuery): DocumentGroupResult {
    const byKey = new Map<string, { keys: unknown[]; docs: DocumentValue[] }>();
    for (const doc of values) {
      const keys = query.groupBy.map((p) => {
        const v = this._valueAt(doc, p);
        return v === MISSING ? null : v;
      });
      const id = JSON.stringify(keys);
      const group = byKey.get(id) ?? { keys, docs: [] };
      group.docs.push(doc);
      byKey.set(id, group);
    }
    // Without groupBy, all documents are one group, also none.
    if (query.groupBy.length === 0 && byKey.size === 0) {
      byKey.set('[]', { keys: [], docs: [] });
    }
    // A row per group, so the conditions and the order of documents apply to it.
    const rows = [...byKey.values()].map(({ keys, docs }) => ({
      keys: Object.fromEntries(keys.map((k, i) => [`g${String(i)}`, k])),
      values: Object.fromEntries(query.values.map((v) => [v.as, this._value(docs, v)])),
    })) as DocumentValue[];
    const orders: DocumentOrder[] = (query.orderBy ?? []).map((o) => {
      const at = query.groupBy.indexOf(o.by);
      return { path: at === -1 ? `values.${o.by}` : `keys.g${String(at)}`, direction: o.direction };
    });
    // The group keys name a group, so they end the order: the groups of a scan come in the order
    // the store gave their first documents, which no store promises.
    if (this.hasGroupOrder(query)) {
      const named = new Set(orders.map((o) => o.path));
      orders.push(
        ...query.groupBy.flatMap((_p, i): DocumentOrder[] =>
          named.has(`keys.g${String(i)}`) ? [] : [{ path: `keys.g${String(i)}`, direction: 'asc' }],
        ),
      );
    }
    const having: DocumentCondition[] = (query.having ?? []).map((h) => ({
      path: `values.${h.as}`,
      op: h.op,
      ...(h.values === undefined ? {} : { values: h.values }),
    }));
    const found = rows
      .filter((r) => this.matches(r, having))
      .sort((a, b) => this.compare(a, b, orders));
    const groups: DocumentGroup[] = this.window(found, query.offset, query.limit).map((r) => ({
      keys: query.groupBy.map((_p, i) => (r['keys'] as Record<string, unknown>)[`g${String(i)}`]),
      values: r['values'] as Record<string, number | null>,
    }));
    return { groups, total: found.length };
  }

  hasGroupOrder(query: DocumentGroupQuery): boolean {
    return (
      (query.orderBy ?? []).length > 0 || query.limit !== undefined || query.offset !== undefined
    );
  }

  /** The value at a dotted path, or `MISSING`. */
  private _valueAt(doc: DocumentValue, path: string): unknown {
    let current: unknown = doc;
    for (const segment of path.split('.')) {
      if (!isObject(current) || !Object.hasOwn(current, segment)) {
        return MISSING;
      }
      current = current[segment];
    }
    return current;
  }

  /** A value of a group: `count` of documents (or of those with a value), else over numbers only. */
  private _value(docs: readonly DocumentValue[], value: DocumentGroupValue): number | null {
    const path = value.path;
    if (value.fn === 'count') {
      return path === undefined
        ? docs.length
        : docs.filter((d) => {
            const v = this._valueAt(d, path);
            return v !== MISSING && v !== null;
          }).length;
    }
    const numbers = docs
      .map((d) => (path === undefined ? MISSING : this._valueAt(d, path)))
      .filter((v): v is number => typeof v === 'number');
    if (numbers.length === 0) {
      return null;
    }
    const sum = numbers.reduce((a, b) => a + b, 0);
    switch (value.fn) {
      case 'sum':
        return sum;
      case 'avg':
        return sum / numbers.length;
      case 'min':
        return Math.min(...numbers);
      case 'max':
        return Math.max(...numbers);
    }
  }

  /**
   * Whether a document matches a part of the conditions; the semantics of `DocumentAny` and
   * `DocumentOr` too.
   */
  private _part(doc: DocumentValue, part: DocumentWhere): boolean {
    if ('or' in part) {
      return part.or.some((branch) => this.matches(doc, branch));
    }
    if (!('any' in part)) {
      return this._condition(doc, part);
    }
    const list = this._valueAt(doc, part.any);
    return (
      Array.isArray(list) &&
      list.some((item: unknown) => isObject(item) && this.matches(item, part.where))
    );
  }

  /** Whether a document matches a condition; the semantics of `DocumentCondition`. */
  private _condition(doc: DocumentValue, condition: DocumentCondition): boolean {
    const x = this._valueAt(doc, condition.path);
    const values = condition.values ?? [];
    const v = values[0];
    if (condition.op === 'null') {
      return x === null;
    }
    if (condition.op === 'not-null') {
      return x !== MISSING && x !== null;
    }
    if (condition.op === 'undefined') {
      return x === MISSING;
    }
    if (condition.op === 'not-undefined') {
      return x !== MISSING;
    }
    if (x === MISSING || x === null) {
      return false;
    }
    const sameType = typeof x === typeof v;
    const str = typeof x === 'string' ? x : undefined;
    const arr = Array.isArray(x) ? (x as unknown[]) : undefined;
    switch (condition.op) {
      case 'true':
        return x === true;
      case 'false':
        return x === false;
      case 'empty-array':
        return arr?.length === 0;
      case 'not-empty-array':
        return arr !== undefined && arr.length > 0;
      case 'eq':
        return x === v;
      case 'not-eq':
        return x !== v;
      case 'gt':
        return sameType && (x as number) > (v as number);
      case 'gte':
        return sameType && (x as number) >= (v as number);
      case 'lt':
        return sameType && (x as number) < (v as number);
      case 'lte':
        return sameType && (x as number) <= (v as number);
      case 'between':
      case 'not-between': {
        const inside = (x as number) >= (v as number) && (x as number) <= (values[1] as number);
        return sameType && (condition.op === 'between' ? inside : !inside);
      }
      case 'starts':
        return str?.startsWith(v as string) === true;
      case 'not-starts':
        return str !== undefined && !str.startsWith(v as string);
      case 'ends':
        return str?.endsWith(v as string) === true;
      case 'not-ends':
        return str !== undefined && !str.endsWith(v as string);
      case 'contains':
        return str?.includes(v as string) === true;
      case 'not-contains':
        return str !== undefined && !str.includes(v as string);
      case 'matches':
        return str !== undefined && this._pattern(condition).test(str);
      case 'not-matches':
        return str !== undefined && !this._pattern(condition).test(str);
      case 'in':
        return values.includes(x as string);
      case 'not-in':
        return !values.includes(x as string);
      case 'includes':
        return arr !== undefined && values.every((i) => arr.includes(i));
      case 'not-includes':
        return arr !== undefined && !values.every((i) => arr.includes(i));
      case 'intersects':
        return arr !== undefined && values.some((i) => arr.includes(i));
      case 'not-intersects':
        return arr !== undefined && !values.some((i) => arr.includes(i));
      case 'exists':
        return isObject(x) && values.every((k) => Object.hasOwn(x, k as string));
      case 'not-exists':
        return isObject(x) && !values.every((k) => Object.hasOwn(x, k as string));
    }
  }

  /** The pattern of a `matches` condition, compiled the first time a document needs it. */
  private _pattern(condition: DocumentCondition): DocumentPattern {
    let pattern = this._patterns.get(condition);
    if (pattern === undefined) {
      pattern = queryCheck.pattern(condition);
      this._patterns.set(condition, pattern);
    }
    return pattern;
  }

  /** The order of two values (or `MISSING`) in the collation of `compare`, ascending. */
  private _order(x: unknown, y: unknown): number {
    const result = this._rank(x) - this._rank(y);
    if (result === 0 && (typeof x === 'number' || typeof x === 'string')) {
      return x < (y as typeof x) ? -1 : x > (y as typeof x) ? 1 : 0;
    }
    return result;
  }

  /** The collation rank of SQL++: missing, null, false, true, numbers, strings, arrays, objects. */
  private _rank(x: unknown): number {
    if (x === MISSING) return 0;
    if (x === null) return 1;
    if (x === false) return 2;
    if (x === true) return 3;
    if (typeof x === 'number') return 4;
    if (typeof x === 'string') return 5;
    return Array.isArray(x) ? 6 : 7;
  }
}

/** The query AST evaluated in JavaScript. */
export const documentMatcher: DocumentMatcher = new DocumentMatcherImpl();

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

/**
 * Builds SQL++ from checked conditions. Paths are quoted segment by segment; values become named
 * parameters, or JSON literals for index definitions, which take no parameters.
 */
export class CouchbaseSql {
  /** The named parameters collected so far. */
  readonly parameters: Record<string, unknown> = {};
  private _alias: string | undefined;
  private readonly _isInline: boolean;
  /** The variables of `ANY` made so far (of `any` parts and of list operators), so nested ones get their own names. */
  private _variables = 0;

  /**
   * @param alias - prefix of every path (`d` for `FROM ... AS d`), none for index definitions.
   * @param isInline - values as JSON literals instead of parameters.
   */
  constructor(alias: string | undefined, isInline = false) {
    this._alias = alias;
    this._isInline = isInline;
  }

  /** A quoted path: `` d.`a`.`b` ``. */
  path(path: string): string {
    const quoted = queryCheck
      .path(path)
      .map((s) => `\`${s}\``)
      .join('.');
    return this._alias === undefined ? quoted : `${this._alias}.${quoted}`;
  }

  /** A value: a named parameter, or a JSON literal. */
  value(value: unknown): string {
    if (this._isInline) {
      return JSON.stringify(value);
    }
    const name = `p${String(Object.keys(this.parameters).length)}`;
    this.parameters[name] = value;
    return `$${name}`;
  }

  /** The conditions joined with AND, or `TRUE` for none. */
  where(conditions: readonly DocumentWhere[]): string {
    return conditions.length === 0
      ? 'TRUE'
      : conditions.map((c) => `(${this.part(c)})`).join(' AND ');
  }

  /** A part of the conditions: a condition, an `any`, or an `or` of AND lists. */
  part(part: DocumentWhere): string {
    if ('or' in part) {
      return part.or.map((branch) => `(${this.where(branch)})`).join(' OR ');
    }
    return 'any' in part ? this.any(part) : this.condition(part);
  }

  /** `ANY v IN <list> SATISFIES <conditions on v> END`; false for a field that is not a list. */
  any(part: DocumentAny): string {
    const list = this.path(part.any);
    const name = `v${String(this._variables++)}`;
    const outer = this._alias;
    this._alias = name;
    try {
      return `ANY ${name} IN ${list} SATISFIES ${this.where(part.where)} END`;
    } finally {
      this._alias = outer;
    }
  }

  /**
   * `CREATE INDEX ... IF NOT EXISTS` of an index (a builder for index definitions). With
   * `endsWithKey` the last index key is `META().id`, so an ordered page is read from the index; a
   * list index is an array index over the elements, `DISTINCT ARRAY v FOR v IN <field> END`, which
   * `intersects` and `includes` use. `isDescending` makes every key `DESC`: an index is read in its
   * own direction only.
   */
  createIndex(keyspace: string, index: DocumentIndex, endsWithKey: boolean): string {
    const keys =
      index.isList === true
        ? [`DISTINCT ARRAY v FOR v IN ${this.path(index.fields[0] ?? '')} END`]
        : index.fields.map((f) => this.path(f));
    const where = (index.where ?? []).length === 0 ? '' : ` WHERE ${this.where(index.where ?? [])}`;
    const direction = index.isDescending === true ? ' DESC' : '';
    const all = [...keys, ...(endsWithKey ? ['META().id'] : [])].map((k) => `${k}${direction}`);
    return `CREATE INDEX \`${index.name}\` IF NOT EXISTS ON ${keyspace}(${all.join(', ')})${where}`;
  }

  /**
   * The documents strictly after a place in the order `ORDER BY <orderBy>, META(d).id` (the id in the
   * direction of the last term, `documentMatcher.keyDirection`): one
   * branch per term (the terms before it at the place, this one beyond it), then the key. SQL++
   * compares values of different types in the collation order of `ORDER BY` (a number is below
   * every string, a string below every array), so `>` and `<` follow the sort for every valued
   * value, lists and objects too; MISSING and NULL, which compare as neither, are the two places
   * before all of them and are written out (`IS MISSING`, `IS NULL`, `IS VALUED`).
   */
  after(orderBy: readonly DocumentOrder[], after: DocumentAfter): string {
    const branches: string[] = [];
    const same: string[] = [];
    const and = (parts: readonly string[]): string => parts.map((p) => `(${p})`).join(' AND ');
    for (const [i, order] of orderBy.entries()) {
      const x = this.path(order.path);
      const value = after.values[i];
      const bound = value === undefined || value === null ? '' : this.value(value);
      const beyond =
        order.direction === 'asc'
          ? value === undefined
            ? `${x} IS NOT MISSING`
            : value === null
              ? `${x} IS VALUED`
              : `${x} > ${bound}`
          : value === undefined
            ? undefined
            : value === null
              ? `${x} IS MISSING`
              : `${x} < ${bound} OR ${x} IS NOT VALUED`;
      if (beyond !== undefined) {
        branches.push(and([...same, beyond]));
      }
      same.push(
        value === undefined
          ? `${x} IS MISSING`
          : value === null
            ? `${x} IS NULL`
            : `${x} = ${bound}`,
      );
    }
    const id = this._alias === undefined ? 'META().id' : `META(${this._alias}).id`;
    const beyondKey = documentMatcher.keyDirection(orderBy) === 'asc' ? '>' : '<';
    branches.push(and([...same, `${id} ${beyondKey} ${this.value(after.key)}`]));
    return branches.map((b) => `(${b})`).join(' OR ');
  }

  /** One condition, with the semantics of `DocumentCondition`. */
  condition(condition: DocumentCondition): string {
    return this.compare(this.path(condition.path), condition);
  }

  /** The value of a group: `fn` over numbers only (`count` over values, or of documents). */
  aggregate(value: DocumentGroupValue): string {
    if (value.path === undefined) {
      return 'COUNT(*)';
    }
    const x = this.path(value.path);
    if (value.fn === 'count') {
      return `COUNT(${x})`;
    }
    // Only numbers count, as in the memory store; a group without one is NULL.
    return `${value.fn.toUpperCase()}(CASE WHEN IS_NUMBER(${x}) THEN ${x} ELSE NULL END)`;
  }

  /** A condition on an expression (a path, or a value of a group), the semantics of `DocumentCondition`. */
  compare(
    x: string,
    condition: Pick<DocumentCondition, 'op' | 'values' | 'isRegexAllowed'>,
  ): string {
    const values = condition.values ?? [];
    const [first, second] = values as [DocumentScalar, DocumentScalar];
    const valued = `${x} IS VALUED AND `;
    const typed = (): string =>
      `${typeof first === 'number' ? 'IS_NUMBER' : 'IS_STRING'}(${x}) AND `;
    const str = `IS_STRING(${x}) AND `;
    const arr = `IS_ARRAY(${x}) AND `;
    // TYPE() instead of IS_OBJECT(): the planner of Couchbase 7.6 overflows its stack on
    // IS_OBJECT(x) AND EVERY ... OBJECT_NAMES(x) and the query service dies.
    const obj = `TYPE(${x}) = "object" AND `;
    // The elements are iterated (ANY v IN x SATISFIES v IN $values END), the form an index over
    // the elements of x (DISTINCT ARRAY v FOR v IN x END) serves; iterating the values instead
    // gives the same result but always scans.
    const element = (list: string): string => {
      const name = `v${String(this._variables++)}`;
      return `ANY ${name} IN ${x} SATISFIES ${name} IN ${list} END`;
    };
    // The values are one or more, so a list holding them all has an element among them: the ANY
    // changes nothing but lets the index narrow the documents first.
    const all = (): string => {
      const list = this.value(values);
      return `${element(list)} AND EVERY _v IN ${list} SATISFIES _v IN ${x} END`;
    };
    const any = (): string => element(this.value(values));
    const keys = (): string => {
      const wanted = this.value([...new Set(values)]);
      return `ARRAY_LENGTH(ARRAY_INTERSECT(OBJECT_NAMES(${x}), ${wanted})) = ARRAY_LENGTH(${wanted})`;
    };
    const starts = (): string => `POSITION(${x}, ${this.value(first)}) = 0`;
    const ends = (): string => `POSITION(REVERSE(${x}), REVERSE(${this.value(first)})) = 0`;
    const regex = (): string =>
      `REGEXP_CONTAINS(${x}, ${this.value(queryCheck.pattern(condition).source)})`;
    switch (condition.op) {
      case 'null':
        return `${x} IS NULL`;
      case 'not-null':
        return `${x} IS NOT NULL`;
      case 'undefined':
        return `${x} IS MISSING`;
      case 'not-undefined':
        return `${x} IS NOT MISSING`;
      case 'true':
        return `${x} = TRUE`;
      case 'false':
        return `${x} = FALSE`;
      case 'empty-array':
        return `${arr}ARRAY_LENGTH(${x}) = 0`;
      case 'not-empty-array':
        return `${arr}ARRAY_LENGTH(${x}) > 0`;
      case 'eq':
        return `${x} = ${this.value(first)}`;
      case 'not-eq':
        return `${valued}${x} != ${this.value(first)}`;
      case 'gt':
        return `${typed()}${x} > ${this.value(first)}`;
      case 'gte':
        return `${typed()}${x} >= ${this.value(first)}`;
      case 'lt':
        return `${typed()}${x} < ${this.value(first)}`;
      case 'lte':
        return `${typed()}${x} <= ${this.value(first)}`;
      case 'between':
        return `${typed()}${x} BETWEEN ${this.value(first)} AND ${this.value(second)}`;
      case 'not-between':
        return `${typed()}${x} NOT BETWEEN ${this.value(first)} AND ${this.value(second)}`;
      case 'starts':
        return `${str}${starts()}`;
      case 'not-starts':
        return `${str}NOT (${starts()})`;
      case 'ends':
        return `${str}${ends()}`;
      case 'not-ends':
        return `${str}NOT (${ends()})`;
      case 'contains':
        return `${str}CONTAINS(${x}, ${this.value(first)})`;
      case 'not-contains':
        return `${str}NOT CONTAINS(${x}, ${this.value(first)})`;
      case 'matches':
        return `${str}${regex()}`;
      case 'not-matches':
        return `${str}NOT ${regex()}`;
      case 'in':
        return `${x} IN ${this.value(values)}`;
      case 'not-in':
        return `${valued}${x} NOT IN ${this.value(values)}`;
      case 'includes':
        return `${arr}${all()}`;
      case 'not-includes':
        return `${arr}NOT (${all()})`;
      case 'intersects':
        return `${arr}${any()}`;
      case 'not-intersects':
        return `${arr}NOT (${any()})`;
      case 'exists':
        return `${obj}${keys()}`;
      case 'not-exists':
        return `${obj}NOT (${keys()})`;
    }
  }
}

import {
  queryCheck,
  type DocumentAny,
  type DocumentCondition,
  type DocumentGroupValue,
  type DocumentHaving,
  type DocumentOp,
  type DocumentScalar,
  type DocumentWhere,
} from '@leyyo/document';

// The comparison of each operator a HAVING takes, over a number of a group.
const HAVING: Partial<Readonly<Record<DocumentOp, string>>> = {
  eq: '=',
  'not-eq': '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

/**
 * Builds SQL over a JSONB column from checked conditions. Paths are `#>` paths, which never step
 * into arrays; values become positional parameters (`$1`, ...), or literals for index definitions,
 * which take no parameters. Strings compare by code point (`COLLATE "C"`), as in the other stores.
 */
export class PostgresSql {
  /** The positional parameters collected so far. */
  readonly parameters: unknown[] = [];
  private _root: string;
  private readonly _isInline: boolean;
  /** The element aliases of `any` made so far, so nested ones get their own names. */
  private _variables = 0;

  /**
   * @param root - the JSONB the paths start at (`d.value` for `FROM ... AS d`, `value` for index
   * definitions).
   * @param isInline - values as literals instead of parameters.
   */
  constructor(root: string, isInline = false) {
    this._root = root;
    this._isInline = isInline;
  }

  /** The JSONB at a path: `(d.value #> '{a,b}')`; SQL NULL when it is missing. */
  path(path: string): string {
    return `(${this._root} #> '{${queryCheck.path(path).join(',')}}')`;
  }

  /** A value as JSONB. */
  json(value: unknown): string {
    return this._value(JSON.stringify(value), 'jsonb');
  }

  /** A list of values, each as JSONB. */
  jsons(values: readonly unknown[]): string {
    if (this._isInline) {
      return `ARRAY[${values.map((v) => this.json(v)).join(', ')}]::jsonb[]`;
    }
    return this._value(
      values.map((v) => JSON.stringify(v)),
      'jsonb[]',
    );
  }

  /** A value as text. */
  text(value: string): string {
    return this._value(value, 'text');
  }

  /** A value as a number. */
  number(value: number): string {
    return this._value(value, 'numeric');
  }

  /** The conditions joined with AND, or `TRUE` for none. */
  where(conditions: readonly DocumentWhere[]): string {
    return conditions.length === 0
      ? 'TRUE'
      : conditions.map((c) => `(${'any' in c ? this.any(c) : this.condition(c)})`).join(' AND ');
  }

  /** One element of the list matches every condition; elements that are not objects never do. */
  any(part: DocumentAny): string {
    const list = this.path(part.any);
    const name = `v${String(this._variables++)}`;
    const outer = this._root;
    this._root = `${name}.e`;
    try {
      const inner = this.where(part.where);
      return (
        `CASE WHEN jsonb_typeof(${list}) = 'array' THEN EXISTS (SELECT 1 FROM ` +
        `jsonb_array_elements(${list}) AS ${name}(e) WHERE jsonb_typeof(${name}.e) = 'object' ` +
        `AND ${inner}) ELSE false END`
      );
    } finally {
      this._root = outer;
    }
  }

  /** One condition, with the semantics of `DocumentCondition`. */
  condition(condition: DocumentCondition): string {
    return this.compare(this.path(condition.path), condition);
  }

  /** A value of a group, as a number: `fn` over numbers only (`count` over values, or rows). */
  aggregate(value: DocumentGroupValue): string {
    if (value.path === undefined) {
      return 'count(*)::float8';
    }
    const x = this.path(value.path);
    if (value.fn === 'count') {
      return `count(CASE WHEN ${x} IS NOT NULL AND jsonb_typeof(${x}) <> 'null' THEN 1 END)::float8`;
    }
    return `${value.fn}(CASE WHEN jsonb_typeof(${x}) = 'number' THEN (${x})::numeric END)::float8`;
  }

  /** A HAVING condition on the number of a group value. */
  having(x: string, having: DocumentHaving): string {
    const [first = 0, second = 0] = (having.values ?? []) as number[];
    if (having.op === 'null') {
      return `${x} IS NULL`;
    }
    if (having.op === 'not-null') {
      return `${x} IS NOT NULL`;
    }
    if (having.op === 'between' || having.op === 'not-between') {
      const not = having.op === 'between' ? '' : 'NOT ';
      return `${x} ${not}BETWEEN ${this.number(first)} AND ${this.number(second)}`;
    }
    const op = HAVING[having.op];
    // The checks of the base let no other operator into a HAVING.
    return op === undefined ? 'FALSE' : `${x} ${op} ${this.number(first)}`;
  }

  /** A condition on the JSONB expression `x`, the semantics of `DocumentCondition`. */
  compare(x: string, condition: Pick<DocumentCondition, 'op' | 'values'>): string {
    const values = condition.values ?? [];
    const [first, second] = values as [DocumentScalar, DocumentScalar];
    const type = `jsonb_typeof(${x})`;
    const scalar = `(${x} #>> '{}')`;
    const isValued = `${x} IS NOT NULL AND ${type} <> 'null'`;
    const isString = `${type} = 'string'`;
    const isArray = `${type} = 'array'`;
    const when = (test: string, then: string): string =>
      `CASE WHEN ${test} THEN ${then} ELSE false END`;
    // Numbers compare as numbers, strings by code point; a value of another type never matches.
    const ordered = (op: string): string =>
      typeof first === 'number'
        ? when(`${type} = 'number'`, `(${x})::numeric ${op} ${this.number(first)}`)
        : when(isString, `${scalar} COLLATE "C" ${op} ${this.text(String(first))}`);
    const between = (not: string): string => {
      if (typeof first === 'number') {
        return when(
          `${type} = 'number'`,
          `(${x})::numeric ${not}BETWEEN ${this.number(first)} AND ${this.number(second as number)}`,
        );
      }
      return when(
        isString,
        `${scalar} COLLATE "C" ${not}BETWEEN ${this.text(String(first))} AND ${this.text(String(second))}`,
      );
    };
    const text = (): string => this.text(String(first));
    const starts = (): string => `starts_with(${scalar}, ${text()})`;
    const ends = (): string => {
      const value = text();
      return `right(${scalar}, char_length(${value})) = ${value}`;
    };
    const contains = (): string => `strpos(${scalar}, ${text()}) > 0`;
    const regex = (): string =>
      `${scalar} ~ ${this.text(queryCheck.pattern(String(first)).source)}`;
    const all = (): string => `${x} @> ${this.json(values)}`;
    const some = (): string => `${x} @> ANY(${this.jsons(values.map((v) => [v]))})`;
    const keys = (): string => `${x} ?& ${this._texts([...new Set(values.map(String))])}`;
    switch (condition.op) {
      case 'null':
        return `${x} = 'null'::jsonb`;
      case 'not-null':
        return isValued;
      case 'undefined':
        return `${x} IS NULL`;
      case 'not-undefined':
        return `${x} IS NOT NULL`;
      case 'true':
        return `${x} = 'true'::jsonb`;
      case 'false':
        return `${x} = 'false'::jsonb`;
      case 'empty-array':
        return when(isArray, `jsonb_array_length(${x}) = 0`);
      case 'not-empty-array':
        return when(isArray, `jsonb_array_length(${x}) > 0`);
      case 'eq':
        return `${x} = ${this.json(first)}`;
      case 'not-eq':
        return when(isValued, `${x} <> ${this.json(first)}`);
      case 'gt':
        return ordered('>');
      case 'gte':
        return ordered('>=');
      case 'lt':
        return ordered('<');
      case 'lte':
        return ordered('<=');
      case 'between':
        return between('');
      case 'not-between':
        return between('NOT ');
      case 'starts':
        return when(isString, starts());
      case 'not-starts':
        return when(isString, `NOT ${starts()}`);
      case 'ends':
        return when(isString, ends());
      case 'not-ends':
        return when(isString, `NOT (${ends()})`);
      case 'contains':
        return when(isString, contains());
      case 'not-contains':
        return when(isString, `NOT (${contains()})`);
      case 'matches':
        return when(isString, regex());
      case 'not-matches':
        return when(isString, `NOT (${regex()})`);
      case 'in':
        return `${x} = ANY(${this.jsons(values)})`;
      case 'not-in':
        return when(isValued, `NOT (${x} = ANY(${this.jsons(values)}))`);
      case 'includes':
        return when(isArray, all());
      case 'not-includes':
        return when(isArray, `NOT (${all()})`);
      case 'intersects':
        return when(isArray, some());
      case 'not-intersects':
        return when(isArray, `NOT (${some()})`);
      case 'exists':
        return when(`${type} = 'object'`, keys());
      case 'not-exists':
        return when(`${type} = 'object'`, `NOT (${keys()})`);
    }
  }

  /** A list of strings as text[]. */
  private _texts(values: readonly string[]): string {
    if (this._isInline) {
      return `ARRAY[${values.map((v) => this.text(v)).join(', ')}]::text[]`;
    }
    return this._value(values, 'text[]');
  }

  /** A parameter of the type, or the literal of a value for an index definition. */
  private _value(value: unknown, type: string): string {
    if (!this._isInline) {
      this.parameters.push(value);
      return `$${String(this.parameters.length)}::${type}`;
    }
    const literal =
      typeof value === 'number' ? `(${String(value)})` : `'${String(value).replaceAll("'", "''")}'`;
    return `${literal}::${type}`;
  }
}

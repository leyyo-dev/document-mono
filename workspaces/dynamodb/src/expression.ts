import {
  queryCheck,
  type DocumentCondition,
  type DocumentScalar,
  type DocumentWhere,
} from '@leyyo/document';

/** The attribute holding a document's body. */
export const BODY = 'v';

/** The most operands DynamoDB takes in `IN`. */
export const MAX_IN = 100;

/**
 * Builds DynamoDB filter expressions from checked conditions on the body (`v`). Every segment of a
 * path is a name placeholder (many words are reserved) and every value a value placeholder. The
 * expressions keep the semantics of `DocumentCondition`: DynamoDB's `<>` and `NOT` are true for a
 * missing or null attribute, so those operators get a check of the type first.
 */
export class DynamoExpression {
  /** `ExpressionAttributeNames`. */
  readonly names: Record<string, string> = {};
  /** `ExpressionAttributeValues`. */
  readonly values: Record<string, unknown> = {};
  private readonly _namesBySegment = new Map<string, string>();

  /** The conditions joined with AND; `undefined` for none. */
  filter(where: readonly DocumentWhere[]): string | undefined {
    const parts = where.flatMap((w) => {
      const part = this.part(w);
      return part === undefined ? [] : [`(${part})`];
    });
    return parts.length === 0 ? undefined : parts.join(' AND ');
  }

  /**
   * A part of the conditions: a condition, or an `or` of AND lists; `undefined` for an `any`, which
   * is never native. The driver's split keeps an `or` native only when all of it is.
   */
  part(part: DocumentWhere): string | undefined {
    if ('any' in part) {
      return undefined;
    }
    if ('or' in part) {
      // DynamoDB refuses redundant parentheses: a branch of one part is already in its own.
      return part.or
        .map((branch) => {
          const inner = this.filter(branch) ?? '';
          return branch.length === 1 ? inner : `(${inner})`;
        })
        .join(' OR ');
    }
    return this.condition(part);
  }

  /** The document path of a dotted path in the body: `#v.#n0.#n1`. */
  path(path: string): string {
    // DynamoDB refuses a name no expression uses, so the body is named when a path first is.
    this.names['#v'] = BODY;
    return ['#v', ...queryCheck.path(path).map((s) => this._name(s))].join('.');
  }

  /** The placeholder of a top-level attribute (the key, a copy of an index), whatever its name. */
  attribute(name: string): string {
    return this._name(name);
  }

  /** One condition; `any`, `ends`, `matches` and an `or` holding them are never native (see the driver's split). */
  condition(condition: DocumentCondition): string {
    const x = this.path(condition.path);
    const values = condition.values ?? [];
    const [first, second] = values as [DocumentScalar, DocumentScalar];
    const type = (t: string): string => `attribute_type(${x}, ${this.value(t)})`;
    // Built only when used: DynamoDB refuses a placeholder the expression does not use.
    const isValued = (): string => `attribute_exists(${x}) AND NOT ${type('NULL')}`;
    const typed = (): string => (typeof first === 'number' ? type('N') : type('S'));
    const list = (): string => values.map((v) => this.value(v)).join(', ');
    const all = (): string => values.map((v) => `contains(${x}, ${this.value(v)})`).join(' AND ');
    const some = (): string => values.map((v) => `contains(${x}, ${this.value(v)})`).join(' OR ');
    const keys = (): string =>
      [...new Set(values.map(String))]
        .map((k) => `attribute_exists(${x}.${this._name(k)})`)
        .join(' AND ');
    switch (condition.op) {
      case 'null':
        return type('NULL');
      case 'not-null':
        return isValued();
      case 'undefined':
        return `attribute_not_exists(${x})`;
      case 'not-undefined':
        return `attribute_exists(${x})`;
      case 'true':
      case 'false':
        return `${x} = ${this.value(condition.op === 'true')}`;
      case 'empty-array':
        return `${type('L')} AND size(${x}) = ${this.value(0)}`;
      case 'not-empty-array':
        return `${type('L')} AND size(${x}) > ${this.value(0)}`;
      case 'eq':
        return `${x} = ${this.value(first)}`;
      case 'not-eq':
        return `${isValued()} AND ${x} <> ${this.value(first)}`;
      case 'gt':
        return `${x} > ${this.value(first)}`;
      case 'gte':
        return `${x} >= ${this.value(first)}`;
      case 'lt':
        return `${x} < ${this.value(first)}`;
      case 'lte':
        return `${x} <= ${this.value(first)}`;
      case 'between':
        return `${x} BETWEEN ${this.value(first)} AND ${this.value(second)}`;
      case 'not-between':
        return `${typed()} AND NOT (${x} BETWEEN ${this.value(first)} AND ${this.value(second)})`;
      case 'starts':
        return `${type('S')} AND begins_with(${x}, ${this.value(first)})`;
      case 'not-starts':
        return `${type('S')} AND NOT begins_with(${x}, ${this.value(first)})`;
      case 'contains':
        return `${type('S')} AND contains(${x}, ${this.value(first)})`;
      case 'not-contains':
        return `${type('S')} AND NOT contains(${x}, ${this.value(first)})`;
      case 'in':
        return `${x} IN (${list()})`;
      case 'not-in':
        return `${isValued()} AND NOT (${x} IN (${list()}))`;
      case 'includes':
        return `${type('L')} AND ${all()}`;
      case 'not-includes':
        return `${type('L')} AND NOT (${all()})`;
      case 'intersects':
        return `${type('L')} AND (${some()})`;
      case 'not-intersects':
        return `${type('L')} AND NOT (${some()})`;
      case 'exists':
        return `${type('M')} AND ${keys()}`;
      case 'not-exists':
        return `${type('M')} AND NOT (${keys()})`;
      // The driver leaves these to the base.
      case 'ends':
      case 'not-ends':
      case 'matches':
      case 'not-matches':
        return 'attribute_exists(pk)';
    }
  }

  /** A value placeholder. */
  value(value: unknown): string {
    const name = `:p${String(Object.keys(this.values).length)}`;
    this.values[name] = value;
    return name;
  }

  /** A name placeholder, one per segment. */
  private _name(segment: string): string {
    let name = this._namesBySegment.get(segment);
    if (name === undefined) {
      name = `#n${String(this._namesBySegment.size)}`;
      this._namesBySegment.set(segment, name);
      this.names[name] = segment;
    }
    return name;
  }
}

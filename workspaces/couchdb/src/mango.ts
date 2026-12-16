import type {
  DocumentCondition,
  DocumentScalar,
  DocumentSplit,
  DocumentWhere,
} from '@leyyo/document';

/** A Mango selector: field names (dotted) to operators, or `$and`, `$or` and `$not`. */
export type MangoSelector = Record<string, unknown>;

/** The field of a document's body: the body sits under `v`, beside `_id`, `_rev`, `c` and `k`. */
export const BODY = 'v';

// The characters of a regular expression that a literal escapes; the others stand for themselves
// in PCRE (Erlang's `re`, which Mango's `$regex` runs).
const REGEX_SPECIAL = /[\\^$.|?*+()[\]{}/-]/g;

/** Turns the conditions of the query AST into Mango selectors. */
export interface CouchdbMango {
  /** The conditions CouchDB answers exactly, and the rest for the base. */
  split(where: readonly DocumentWhere[]): DocumentSplit;
  selector(collection: string, native: readonly DocumentWhere[]): MangoSelector;
}

/**
 * Turns the conditions of the query AST into Mango selectors (`POST /{db}/_find`), for the
 * conditions whose answer in CouchDB is the answer of `documentMatcher`; the base checks the rest
 * on a scan.
 *
 * - Native: `null`, `undefined`, booleans, `eq`, `in` and their `not-` (`$eq` and `$ne`, which
 *   compare whole values; `$in` and `$nin` would take a list holding a value for the value);
 *   ranges (`gt` ... `between`) of numbers, kept to numbers with `$type`; `starts`, `ends`,
 *   `contains` and their `not-` as escaped `$regex` literals; `includes`, `intersects`,
 *   `empty-array` and their `not-` (`$all`, `$size`); an `any` (`$elemMatch`) or an `or` all of
 *   whose conditions are native. Strings are equal as ICU collation says, which takes the
 *   canonically equivalent forms of a text (`é` as one code point or as `e` and an accent) for one.
 * - The rest: ranges of strings (Mango orders strings by ICU collation, `'B' > 'a'`, not by UTF-16
 *   code unit), `matches` (its wildcards keep line breaks apart, and a regular expression is run as
 *   a state machine), `exists` (its keys are any text, which a Mango field name would have to
 *   escape), and an `any` with `undefined` (`$elemMatch` reads a missing field of a plain element
 *   as missing, the base never matches a plain element).
 */
class CouchdbMangoImpl implements CouchdbMango {
  split(where: readonly DocumentWhere[]): DocumentSplit {
    const native: DocumentWhere[] = [];
    const rest: DocumentWhere[] = [];
    for (const part of where) {
      (this._part(part, `${BODY}.`) === undefined ? rest : native).push(part);
    }
    return { native, rest };
  }

  selector(collection: string, native: readonly DocumentWhere[]): MangoSelector {
    const parts = native.map((part) => this._part(part, `${BODY}.`) ?? {});
    return { $and: [{ c: { $eq: collection } }, ...parts] };
  }

  /** The selector of a part, its paths below `prefix`; `undefined` when it is not native. */
  private _part(part: DocumentWhere, prefix: string): MangoSelector | undefined {
    if ('or' in part) {
      const branches = part.or.map((b) => this._all(b, prefix));
      return branches.every((b) => b !== undefined) ? { $or: branches } : undefined;
    }
    if ('any' in part) {
      if (this._hasUndefined(part.where)) {
        return undefined;
      }
      const inner = this._all(part.where, '');
      return inner === undefined ? undefined : { [`${prefix}${part.any}`]: { $elemMatch: inner } };
    }
    return this._condition(part, `${prefix}${part.path}`);
  }

  /** The selector of an AND list; `undefined` when one of it is not native. */
  private _all(where: readonly DocumentWhere[], prefix: string): MangoSelector | undefined {
    const parts = where.map((w) => this._part(w, prefix));
    return parts.every((p) => p !== undefined) ? { $and: parts } : undefined;
  }

  /** Whether an `undefined` condition is in the list, also in its `or` branches. */
  private _hasUndefined(where: readonly DocumentWhere[]): boolean {
    return where.some((w) =>
      'or' in w ? w.or.some((b) => this._hasUndefined(b)) : !('any' in w) && w.op === 'undefined',
    );
  }

  /** The selector of a condition on the field `field`; `undefined` when it is not native. */
  private _condition(condition: DocumentCondition, field: string): MangoSelector | undefined {
    const values: readonly DocumentScalar[] = condition.values ?? [];
    const [first, second] = values;
    const on = (operators: MangoSelector): MangoSelector => ({ [field]: operators });
    // A field of the type whose answer is not `negated`; `$not` alone would match a missing field.
    const typed = (type: string, negated: MangoSelector): MangoSelector => ({
      $and: [on({ $type: type }), { $not: negated }],
    });
    // Present, not null and none of the values: `$ne` compares whole values, `$nin` would take
    // a list holding a value for the value (and fails with `function_clause` when an index
    // serves it and its list holds null).
    const noneOf = (list: readonly DocumentScalar[]): MangoSelector => ({
      $and: [on({ $exists: true, $ne: null }), ...list.map((v) => on({ $ne: v }))],
    });
    // A list holding one of the values: `$all` of one value is membership; `$elemMatch` with
    // `$in` would step into a list inside the list.
    const anyOf = (): MangoSelector => ({ $or: values.map((v) => on({ $all: [v] })) });
    const isNumber = typeof first === 'number';
    switch (condition.op) {
      case 'null':
        return on({ $type: 'null' });
      case 'not-null':
        return on({ $exists: true, $ne: null });
      case 'undefined':
        return on({ $exists: false });
      case 'not-undefined':
        return on({ $exists: true });
      case 'true':
        return on({ $eq: true });
      case 'false':
        return on({ $eq: false });
      case 'eq':
        return on({ $eq: first });
      case 'not-eq':
        return noneOf([first ?? '']);
      case 'in':
        // `$in` takes a list holding a value for the value too: lists are left out.
        return { $and: [on({ $in: values }), { $not: on({ $type: 'array' }) }] };
      case 'not-in':
        return noneOf(values);
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte':
        return isNumber ? on({ $type: 'number', [`$${condition.op}`]: first }) : undefined;
      case 'between':
        return isNumber ? on({ $type: 'number', $gte: first, $lte: second }) : undefined;
      case 'not-between':
        return isNumber
          ? { $and: [on({ $type: 'number' }), { $or: [on({ $lt: first }), on({ $gt: second })] }] }
          : undefined;
      case 'starts':
        return on({ $regex: `^${this._literal(first)}` });
      case 'ends':
        return on({ $regex: `${this._literal(first)}\\z` });
      case 'contains':
        return on({ $regex: this._literal(first) });
      case 'not-starts':
        return typed('string', on({ $regex: `^${this._literal(first)}` }));
      case 'not-ends':
        return typed('string', on({ $regex: `${this._literal(first)}\\z` }));
      case 'not-contains':
        return typed('string', on({ $regex: this._literal(first) }));
      case 'includes':
        return on({ $all: values });
      case 'not-includes':
        return typed('array', on({ $all: values }));
      case 'intersects':
        return anyOf();
      case 'not-intersects':
        return typed('array', anyOf());
      case 'empty-array':
        return on({ $size: 0 });
      case 'not-empty-array':
        return typed('array', on({ $size: 0 }));
      case 'matches':
      case 'not-matches':
      case 'exists':
      case 'not-exists':
        return undefined;
    }
  }

  /** A text as a regular expression that matches exactly it, wherever it stands. */
  private _literal(value: DocumentScalar | undefined): string {
    return String(value ?? '').replace(REGEX_SPECIAL, '\\$&');
  }
}

/** The compiler of Mango selectors. */
export const couchdbMango: CouchdbMango = new CouchdbMangoImpl();

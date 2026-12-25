import type { DocumentCondition, DocumentWhere } from '@leyyo/document';
import { dynamoIndexKey } from './index-key.ts';

/** A global secondary index of a table that the driver made: its name and the paths of its key. */
export interface DynamoIndex {
  readonly name: string;
  /** The path of the partition key. */
  readonly hash: string;
  /** The path of the sort key, when the index has one. */
  readonly range?: string;
}

/** The condition on the sort key of a `Query`: `=`, `BETWEEN` or `begins_with`. */
interface DynamoRangeKey {
  readonly attribute: string;
  readonly op: 'eq' | 'between' | 'begins';
  /** One value, or the two bounds of `between` (both inclusive). */
  readonly values: readonly string[];
}

/** A `Query` on an index: the equality on its partition key and what narrows its sort key. */
interface DynamoIndexPlan {
  readonly index: string;
  readonly hash: { readonly attribute: string; readonly value: string };
  readonly range?: DynamoRangeKey;
}

/**
 * Chooses the global secondary index of a query. An index fits when the conditions (the top
 * level, joined with AND) hold an equality (`eq`, `true`, `false`) on the path of its partition
 * key; a condition on the path of its sort key (`eq`, `true`, `false`, `gt`, `gte`, `lt`, `lte`,
 * `between`, `starts`) narrows the query further. An index with a sort key fits only with such a
 * condition: a document without a value there is not in it, and the condition on the partition key
 * alone would lose the document. The key conditions only narrow what is read:
 * every condition stays in the filter, which decides.
 *
 * Among several fitting indexes the one that narrows most wins: an equality on the sort key, then
 * a range on it, then the partition key alone; the name (ascending) breaks a tie.
 */
interface DynamoIndexPlanner {
  /** The plan of the conditions on the indexes, or `undefined` when none fits (a `Scan`). */
  plan(
    where: readonly DocumentWhere[],
    indexes: readonly DynamoIndex[],
  ): DynamoIndexPlan | undefined;
}

class DynamoIndexPlannerImpl implements DynamoIndexPlanner {
  plan(
    where: readonly DocumentWhere[],
    indexes: readonly DynamoIndex[],
  ): DynamoIndexPlan | undefined {
    const conditions = where.filter((w): w is DocumentCondition => 'op' in w);
    let best: { plan: DynamoIndexPlan; score: number } | undefined;
    for (const index of indexes) {
      const hash = this._equal(conditions, index.hash);
      if (hash === undefined) {
        continue;
      }
      const range = index.range === undefined ? undefined : this._range(conditions, index.range);
      if (index.range !== undefined && range === undefined) {
        // A document without a value at the sort key's path is not in the index: it would be lost.
        continue;
      }
      const score = range === undefined ? 0 : range.op === 'eq' ? 2 : 1;
      if (
        best === undefined ||
        score > best.score ||
        (score === best.score && index.name < best.plan.index)
      ) {
        best = {
          score,
          plan: {
            index: index.name,
            hash: { attribute: dynamoIndexKey.attribute(index.hash), value: hash },
            ...(range === undefined ? {} : { range }),
          },
        };
      }
    }
    return best?.plan;
  }

  /** The copy of the first equality on the path, or `undefined`. */
  private _equal(conditions: readonly DocumentCondition[], path: string): string | undefined {
    for (const condition of conditions) {
      if (condition.path !== path) {
        continue;
      }
      if (condition.op === 'true' || condition.op === 'false') {
        return dynamoIndexKey.encode(condition.op === 'true');
      }
      if (condition.op === 'eq') {
        const copy = dynamoIndexKey.encode(condition.values?.[0]);
        if (copy !== undefined) {
          return copy;
        }
      }
    }
    return undefined;
  }

  /**
   * What narrows the sort key: the first equality on its path; else the first `between`; else the
   * first lower bound (`gt`, `gte`) and the first upper bound (`lt`, `lte`) as one range, a
   * missing side being the end of the type; else the first `starts`. The bounds are inclusive,
   * also for `gt` and `lt` (the filter drops the bound itself), and bounds of two types make no
   * range.
   */
  private _range(
    conditions: readonly DocumentCondition[],
    path: string,
  ): DynamoRangeKey | undefined {
    const attribute = dynamoIndexKey.attribute(path);
    const own = conditions.filter((c) => c.path === path);
    const equal = this._equal(own, path);
    if (equal !== undefined) {
      return { attribute, op: 'eq', values: [equal] };
    }
    const copyOf = (c: DocumentCondition | undefined, at = 0): string | undefined =>
      c === undefined ? undefined : dynamoIndexKey.encode(c.values?.[at]);
    const between = own.find((c) => c.op === 'between');
    const lower = copyOf(between) ?? copyOf(own.find((c) => c.op === 'gt' || c.op === 'gte'));
    const upper = copyOf(between, 1) ?? copyOf(own.find((c) => c.op === 'lt' || c.op === 'lte'));
    const type = (lower ?? upper)?.charAt(0);
    if (type === 's' || type === 'n') {
      const [first, end] = dynamoIndexKey.rangeOf(type);
      const values = [lower ?? first, upper ?? end];
      // Bounds of two types (a number and a text) find nothing; the scan answers that as before.
      return values.every((v) => v.startsWith(type))
        ? { attribute, op: 'between', values }
        : undefined;
    }
    const prefix = copyOf(own.find((c) => c.op === 'starts'));
    return prefix?.startsWith('s:') === true
      ? { attribute, op: 'begins', values: [prefix] }
      : undefined;
  }
}

/** Chooses the global secondary index of a query. */
export const dynamoIndexPlanner: DynamoIndexPlanner = new DynamoIndexPlannerImpl();

// leyyo-define:literal
const ITEMS = ['count', 'sum', 'avg', 'min', 'max'] as const;
/** A function over the documents of a group: how many, the sum, the average, the least or the most of a field. */
export type DocumentAggregate = (typeof ITEMS)[number];
/** Every value of `DocumentAggregate`. */
export const DocumentAggregateItems: readonly [DocumentAggregate, ...DocumentAggregate[]] = ITEMS;

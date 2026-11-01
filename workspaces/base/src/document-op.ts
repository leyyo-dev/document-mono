// samet-define:literal
const ITEMS = [
  'null',
  'not-null',
  'undefined',
  'not-undefined',
  'true',
  'false',
  'empty-array',
  'not-empty-array',
  'eq',
  'not-eq',
  'gt',
  'gte',
  'lt',
  'lte',
  'starts',
  'not-starts',
  'ends',
  'not-ends',
  'matches',
  'not-matches',
  'contains',
  'not-contains',
  'between',
  'not-between',
  'in',
  'not-in',
  'includes',
  'not-includes',
  'intersects',
  'not-intersects',
  'exists',
  'not-exists',
] as const;
/** An operator of a query condition; the same set as the filter request of the `pag` rule. */
export type DocumentOp = (typeof ITEMS)[number];
/** Every operator of a query condition. */
export const DocumentOpItems: readonly [DocumentOp, ...DocumentOp[]] = ITEMS;

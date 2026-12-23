import type { DocumentValue } from '@leyyo/document';

/** The prefix of the attributes the driver keeps for its indexes: `ix.{path}`. */
const PREFIX = 'ix.';

/**
 * The most code points of a string in an index key. A key of a global secondary index is at most
 * 1024 bytes as a sort key (2048 as a partition key); 250 code points are at most 1000 bytes.
 */
const MAX_CODE_POINTS = 250;

/** The most bytes of the name of a key attribute (DynamoDB: 255). */
const MAX_ATTRIBUTE_BYTES = 255;

/**
 * The key attributes of the driver's global secondary indexes. A key of an index is a top-level
 * string, number or binary attribute, and a document's body is a map (`v`), so every indexed path
 * has a copy next to the body: the attribute `ix.{path}`, written with every write of the item.
 *
 * The copy is one string for every scalar, so one index serves a path whatever type its documents
 * hold: `s:` and the text, `n:` and the number in a form that sorts as numbers do, `b:0` or `b:1`.
 * Texts are cut to 250 code points. Cutting and encoding keep the order inside a type, so a key
 * condition built with `encode` finds at least the documents of the condition on the body; the
 * filter on the body decides. A path that is missing, `null`, a list or an object has no copy:
 * the item is not in the index.
 */
interface DynamoIndexKey {
  /** The attribute of a path: `ix.{path}`. */
  attribute(path: string): string;
  /** The path of an attribute, or `undefined` when the attribute is not a copy of the driver. */
  pathOf(attribute: string): string | undefined;
  /** Whether the attribute of the path fits a key attribute's name (255 bytes). */
  isIndexable(path: string): boolean;
  /** The copy of a value, or `undefined` for one that has none. */
  encode(value: unknown): string | undefined;
  /** The first copy of a type and the first text after its last one: the range of the type. */
  rangeOf(type: 's' | 'n' | 'b'): readonly [string, string];
  /** The copies of a body for the paths, by attribute; a path without a copy is left out. */
  copies(value: DocumentValue, paths: readonly string[]): Record<string, string>;
}

class DynamoIndexKeyImpl implements DynamoIndexKey {
  attribute(path: string): string {
    return `${PREFIX}${path}`;
  }

  pathOf(attribute: string): string | undefined {
    return attribute.startsWith(PREFIX) ? attribute.slice(PREFIX.length) : undefined;
  }

  isIndexable(path: string): boolean {
    return Buffer.byteLength(this.attribute(path)) <= MAX_ATTRIBUTE_BYTES;
  }

  encode(value: unknown): string | undefined {
    if (typeof value === 'string') {
      return `s:${this._cut(value)}`;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? `n:${this._sortable(value)}` : undefined;
    }
    if (typeof value === 'boolean') {
      return value ? 'b:1' : 'b:0';
    }
    return undefined;
  }

  rangeOf(type: 's' | 'n' | 'b'): readonly [string, string] {
    // ';' is the character after ':'.
    return [`${type}:`, `${type};`];
  }

  copies(value: DocumentValue, paths: readonly string[]): Record<string, string> {
    const copies: Record<string, string> = {};
    for (const path of paths) {
      const copy = this.encode(this._at(value, path));
      if (copy !== undefined) {
        copies[this.attribute(path)] = copy;
      }
    }
    return copies;
  }

  /** The value at a dotted path of a body; `undefined` when a step is not an object. */
  private _at(value: DocumentValue, path: string): unknown {
    let current: unknown = value;
    for (const segment of path.split('.')) {
      if (typeof current !== 'object' || current === null || Array.isArray(current)) {
        return undefined;
      }
      current = Object.hasOwn(current, segment)
        ? (current as Record<string, unknown>)[segment]
        : undefined;
    }
    return current;
  }

  /**
   * The first 250 code points of a text. DynamoDB orders texts by their UTF-8 bytes, which is the
   * order of their code points, and a prefix of a fixed count of code points keeps that order.
   */
  private _cut(text: string): string {
    if (text.length <= MAX_CODE_POINTS) {
      return text;
    }
    return Array.from(text).slice(0, MAX_CODE_POINTS).join('');
  }

  /**
   * A number as 16 hex digits that sort as the numbers do: the bits of the double, the sign bit
   * flipped for a positive one and every bit for a negative one. `-0` is `0`.
   */
  private _sortable(value: number): string {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value === 0 ? 0 : value);
    if ((bytes.readUInt8(0) & 0x80) === 0) {
      bytes.writeUInt8(bytes.readUInt8(0) | 0x80, 0);
    } else {
      for (let at = 0; at < bytes.length; at++) {
        bytes.writeUInt8(~bytes.readUInt8(at) & 0xff, at);
      }
    }
    return bytes.toString('hex');
  }
}

/** The key attributes of the driver's global secondary indexes. */
export const dynamoIndexKey: DynamoIndexKey = new DynamoIndexKeyImpl();

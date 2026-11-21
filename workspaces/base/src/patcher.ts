import type { DocumentPatch, DocumentValue } from './collection.ts';
/**
 * Applies a patch to a body in memory, for the stores that cannot patch on the server (DynamoDB,
 * Cosmos DB, Firestore, the memory store).
 */
export interface DocumentPatcher {
  /**
   * A copy of `value` after `patch`: set paths are created, a parent that is not an object is
   * replaced; unset paths that do not exist are skipped. `value` stays as it is.
   */
  apply(value: DocumentValue, patch: DocumentPatch): DocumentValue;
}

class DocumentPatcherImpl implements DocumentPatcher {
  apply(value: DocumentValue, patch: DocumentPatch): DocumentValue {
    const next = structuredClone(value);
    for (const [path, v] of Object.entries(patch.set ?? {})) {
      const segments = path.split('.');
      const last = segments.pop() ?? path;
      let target: Record<string, unknown> = next;
      for (const segment of segments) {
        const child = target[segment];
        target = this._isObject(child) ? child : (target[segment] = {});
      }
      target[last] = structuredClone(v);
    }
    for (const path of patch.unset ?? []) {
      const segments = path.split('.');
      const last = segments.pop() ?? path;
      let parent: unknown = next;
      for (const segment of segments) {
        parent = this._isObject(parent) ? parent[segment] : undefined;
      }
      if (this._isObject(parent)) {
        Reflect.deleteProperty(parent, last);
      }
    }
    return next;
  }

  private _isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

/** The patcher of the stores that patch in memory. */
export const documentPatcher: DocumentPatcher = new DocumentPatcherImpl();

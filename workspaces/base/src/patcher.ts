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
        const child = this._own(target, segment);
        if (this._isObject(child)) {
          target = child;
        } else {
          const made: Record<string, unknown> = {};
          this._setOwn(target, segment, made);
          target = made;
        }
      }
      this._setOwn(target, last, structuredClone(v));
    }
    for (const path of patch.unset ?? []) {
      const segments = path.split('.');
      const last = segments.pop() ?? path;
      let parent: unknown = next;
      for (const segment of segments) {
        parent = this._isObject(parent) ? this._own(parent, segment) : undefined;
      }
      if (this._isObject(parent)) {
        Reflect.deleteProperty(parent, last);
      }
    }
    return next;
  }

  /** An own member; an inherited one (`constructor`, `toString`) is none: it is shared by all. */
  private _own(target: Record<string, unknown>, key: string): unknown {
    return Object.hasOwn(target, key) ? target[key] : undefined;
  }

  /** Sets an own member, also one named `__proto__`, never the prototype. */
  private _setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  private _isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }
}

/** The patcher of the stores that patch in memory. */
export const documentPatcher: DocumentPatcher = new DocumentPatcherImpl();

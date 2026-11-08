import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the document stores (`docs/hooks.md` of leyyo/common-mono): told when a store opens
 * (`opened`) and closes (`closed`). Attached with `documents.hook(...)`.
 */
export type DocumentHook = SourceHook;

/** The hooks attached with `documents.hook(...)`; the base sends them its events. Not exported. */
export const documentHooks = new HookSet<DocumentHook>('document', '@leyyo/document');

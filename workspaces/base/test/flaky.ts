import { DocumentUnavailableError, type DocumentSettings } from '@leyyo/document';
import {
  DocumentMemory,
  DocumentMemorySetup,
  type DocumentMemoryOptions,
} from '@leyyo/document/testing';

/** A memory store that fails to open while `failOpen` is set, like a server that is down. */
export class FlakyMemory extends DocumentMemory {
  failOpen = false;

  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new FlakyMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  protected override open(): Promise<void> {
    return this.failOpen
      ? Promise.reject(new DocumentUnavailableError({ store: this.name, op: 'connect' }))
      : super.open();
  }
}
